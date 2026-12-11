import type { MappedSection } from "../../native/image.ts";
import { type Bytes, view } from "../../shared/binary.ts";

function matches(bytes: Bytes, offset: number, ...expected: number[]) {
    return expected.every((byte, index) => bytes[offset + index] === byte);
}

export function readX64JumpTable({ address, bytes }: MappedSection, offset: number) {
    if (offset > bytes.length - 16 || (bytes[offset] & 0xfb) !== 0x48 || !matches(bytes, offset + 1, 0x8d)) {
        return;
    }

    // LEA table, [RIP + disp32]; MOVSXD target, [table + index * 4]; ADD target, table; JMP target
    const lea = bytes[offset + 2];
    const table = ((bytes[offset] & 4) << 1) | ((lea >> 3) & 7);
    const [rex, , operand, sib] = bytes.subarray(offset + 7, offset + 11);
    const target = ((rex & 4) << 1) | ((operand >> 3) & 7);
    const index = ((rex & 2) << 2) | ((sib >> 3) & 7);
    const moveRex = 0x48 | ((target >> 3) << 2) | ((index >> 3) << 1) | (table >> 3);
    const moveOperand = 4 | ((target & 7) << 3);
    const moveSib = 0x80 | ((index & 7) << 3) | (table & 7);
    if (
        (lea & 0xc7) !== 5 ||
        !matches(bytes, offset + 7, moveRex, 0x63, moveOperand, moveSib) ||
        (table & 7) === 5 ||
        table === 4 ||
        index === 4 ||
        target === 4 ||
        table === index ||
        target === table
    ) {
        return;
    }

    const add = offset + 11;
    const opcode = bytes[add + 1];
    const [reg, rm] = opcode === 0x01 ? [table, target] : [target, table];
    const addRex = 0x48 | ((reg >> 3) << 2) | (rm >> 3);
    const addOperand = 0xc0 | ((reg & 7) << 3) | (rm & 7);
    const jump = target < 8 ? [0xff, 0xe0 | target] : [0x41, 0xff, 0xe0 | (target & 7)];
    if ((opcode !== 0x01 && opcode !== 0x03) || !matches(bytes, add, addRex, opcode, addOperand, ...jump)) {
        return;
    }

    const tableAddress = address + offset + 7 + view(bytes).getInt32(offset + 3, true);
    return {
        address: tableAddress,
        branchBase: tableAddress,
        entrySize: 4,
        scale: 1,
        end: add + 3 + jump.length,
        index,
        table,
        target
    };
}

export function readX64VisibilityDispatch(code: MappedSection, offset: number) {
    const table = readX64JumpTable(code, offset);
    if (!table || [table.index, table.table, table.target].includes(0)) {
        return;
    }

    // LEA index, [panel - first]; CMP index, limit; JA default
    const { bytes } = code;
    const jump = offset - 2;
    if (jump < 8 || bytes[jump] !== 0x77 || bytes[jump - 3] !== 0x83) {
        return;
    }

    const limit = bytes[jump - 1];
    const operand = bytes[jump - 2];
    const compareRex = (bytes[jump - 4] & 0xf8) === 0x40;
    const index = (operand & 7) | (compareRex && bytes[jump - 4] & 1 ? 8 : 0);

    const leaEnd = compareRex ? jump - 4 : jump - 3;
    const leaRex = (bytes[leaEnd - 4] & 0xf8) === 0x40;
    const start = leaRex ? leaEnd - 4 : leaEnd - 3;
    const leaOperand = bytes[start + (leaRex ? 1 : 0) + 1];
    const destination = (leaOperand >> 3) & 7;
    const firstPanel = -((bytes[leaEnd - 1] << 24) >> 24);
    if (
        start < 0 ||
        bytes[start + (leaRex ? 1 : 0)] !== 0x8d ||
        operand >> 6 !== 3 ||
        leaOperand >> 6 !== 1 ||
        (leaRex && bytes[start] & 4 ? destination + 8 : destination) !== index ||
        firstPanel < 0 ||
        limit > 0x7f
    ) {
        return;
    }

    return {
        ...table,
        start,
        firstPanel,
        count: limit + 1,
        visibleTarget: () => (target: number) => x64ReturnsTrue(code, target)
    };
}

function x64ReturnsTrue(code: MappedSection, target: number) {
    const offset = target - code.address;
    return (
        matches(code.bytes, offset, 0xb0, 0x01, 0xc3) || matches(code.bytes, offset, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3)
    );
}
