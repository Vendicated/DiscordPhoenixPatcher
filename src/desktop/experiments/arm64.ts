import type { MappedSection } from "../../native/image.ts";
import { arm64DirectBranchTarget, arm64PcRelativeAddress } from "../../native/references.ts";
import { view } from "../../shared/binary.ts";

function is(instruction: number, mask: number, opcode: number) {
    return ((instruction ^ opcode) & mask) === 0;
}

function register(instruction: number, shift = 0) {
    return (instruction >>> shift) & 31;
}

function immediate(instruction: number) {
    return (instruction >>> 10) & 0xfff;
}

function moveOne(instruction: number) {
    return is(instruction, 0xffffffe0, 0x52800020) ? register(instruction) : undefined;
}

function instructions(code: MappedSection) {
    const data = view(code.bytes);
    return (offset: number) => data.getUint32(offset, true);
}

function isBranch(instruction: number) {
    return (
        is(instruction, 0xfc000000, 0x14000000) ||
        is(instruction, 0xff000010, 0x54000000) ||
        is(instruction, 0x7e000000, 0x34000000) ||
        is(instruction, 0x7e000000, 0x36000000) ||
        is(instruction, 0xfffffc1f, 0xd61f0000) ||
        instruction === 0xd65f03c0
    );
}

function branchTarget(offset: number, instruction: number) {
    if (is(instruction, 0xfc000000, 0x14000000)) {
        return offset + ((instruction << 6) >> 6) * 4;
    }
    if (is(instruction, 0xff000010, 0x54000000)) {
        return offset + ((instruction << 8) >> 13) * 4;
    }
    if (is(instruction, 0x7e000000, 0x34000000)) {
        return offset + ((instruction << 8) >> 13) * 4;
    }
    if (is(instruction, 0x7e000000, 0x36000000)) {
        return offset + ((instruction << 13) >> 18) * 4;
    }
}

export function readArm64JumpTable(code: MappedSection, offset: number) {
    const read = instructions(code);
    if (offset > code.bytes.length - 32 || !is(read(offset), 0x9f000000, 0x90000000)) {
        return;
    }

    // ADRP/ADD locate the entries, ADR supplies the branch base, and the entry is scaled by four.
    const page = read(offset);
    const add = read(offset + 4);
    const table = register(page);
    if (!is(add, 0xffc003ff, 0x91000000 | (table << 5) | table)) {
        return;
    }

    const extra = read(offset + 8);
    const bitExtract = is(extra, 0xffc00000, 0xd3400000);
    const baseOffset = offset + (bitExtract ? 12 : 8);
    const base = read(baseOffset);
    const load = read(baseOffset + 4);
    const addOffset = read(baseOffset + 8);
    const target = register(base);
    const index = register(load, 16);
    const entrySize = is(load, 0xffe0fc00, 0x38606800) ? 1 : is(load, 0xffe0fc00, 0x78607800) ? 2 : 0;
    if (
        !entrySize ||
        !is(base, 0x9f000000, 0x10000000) ||
        register(load, 5) !== table ||
        table === index ||
        target === table ||
        target === index ||
        register(load) === target ||
        (bitExtract && [table, index].includes(register(extra))) ||
        !is(addOffset, 0xffffffff, 0x8b000800 | (register(load) << 16) | (target << 5) | target)
    ) {
        return;
    }

    const knownOne = moveOne(read(baseOffset + 12));
    const branch = baseOffset + (knownOne === undefined ? 12 : 16);
    if (!is(read(branch), 0xffffffff, 0xd61f0000 | (target << 5)) || knownOne === target) {
        return;
    }

    return {
        address: arm64PcRelativeAddress(page, code.address + offset) + immediate(add),
        branchBase: arm64PcRelativeAddress(base, code.address + baseOffset),
        entrySize,
        scale: 4,
        end: branch + 4,
        index,
        written: [table, target, register(load), ...(bitExtract ? [register(extra)] : [])],
        knownOne
    };
}

export function readArm64VisibilityDispatch(code: MappedSection, offset: number) {
    const table = readArm64JumpTable(code, offset);
    if (!table || offset < 20) {
        return;
    }

    const read = instructions(code);
    // SUB index, panel, #first; CMP index, #limit; B.HI default
    const bitExtract = is(read(offset - 4), 0xffc00000, 0xd3400000);
    const bounds = offset - (bitExtract ? 8 : 4);
    const compare = read(bounds - 4);
    const cset = is(read(bounds - 8), 0xffff0fe0, 0x1a9f07e0);
    const start = bounds - (cset ? 12 : 8);
    const sub = read(start);
    if (
        !is(read(bounds), 0xff00001f, 0x54000008) ||
        !is(compare, 0xffc003ff, 0x7100001f | (table.index << 5)) ||
        !is(sub, 0xffc0001f, 0x51000000 | table.index) ||
        (cset && register(read(bounds - 8)) === table.index) ||
        (bitExtract && register(read(offset - 4)) === table.index)
    ) {
        return;
    }

    const written = [table.index, ...table.written];
    if (cset) {
        written.push(register(read(bounds - 8)));
    }
    if (bitExtract) {
        written.push(register(read(offset - 4)));
    }
    return {
        ...table,
        start,
        firstPanel: immediate(sub),
        count: immediate(compare) + 1,
        visibleTarget: (range: { start: number; end: number }) =>
            arm64VisibleTarget(code, start, table.knownOne, written, range)
    };
}

function arm64VisibleTarget(
    code: MappedSection,
    switchStart: number,
    knownOne: number | undefined,
    written: number[],
    range: { start: number; end: number }
) {
    const read = instructions(code);
    const first = range.start - code.address;
    const end = range.end - code.address;
    // A TBZ at function entry can enter the switch with an already initialized return register.
    for (const offset of [first, first + 4]) {
        if (knownOne !== undefined || offset + 8 > switchStart) {
            break;
        }
        const initialized = moveOne(read(offset));
        const branch = read(offset + 4);
        const target = offset + 4 + ((branch << 13) >> 18) * 4;
        if (
            initialized !== undefined &&
            is(branch, 0x7f000000, 0x36000000) &&
            target === switchStart &&
            !written.includes(initialized)
        ) {
            knownOne = initialized;
        }
    }

    return (address: number) => {
        let offset = address - code.address;
        if (offset < first || offset > end - 4) {
            return false;
        }
        const initialized = moveOne(read(offset));
        const result = initialized ?? knownOne;
        if (initialized !== undefined) {
            offset += 4;
        }
        if (result === undefined || result === 31 || offset > end - 4) {
            return false;
        }
        const branch = read(offset);
        const outlined = is(branch, 0xfc000000, 0x14000000);
        if (outlined) {
            offset = arm64DirectBranchTarget(branch, offset);
        }
        return (
            offset >= 0 &&
            offset <= (outlined ? code.bytes.length : end) - 8 &&
            read(offset) === (0x12000000 | (result << 5)) &&
            read(offset + 4) === 0xd65f03c0
        );
    };
}

// Newer builds compile the pane visibility match into a comparison chain instead of a jump table.
// The Experiments arm shares a range check with the neighbouring panes, so it is forced visible.
export function readArm64VisibilityPredicate(
    code: MappedSection,
    panels: number[],
    findRange: (range: { start: number; end: number }) => { start: number; end: number }
) {
    const first = panels[0];
    if (panels.length < 2 || !panels.every((panel, index) => panel === first + index)) {
        return;
    }

    const read = instructions(code);
    const candidates: { offset: number; word: number }[] = [];
    for (let offset = 0; offset < code.bytes.length - 8; offset += 4) {
        // AND w0, result, #1; RET
        const result = register(read(offset), 5);
        if (!is(read(offset), 0x7fc0001f, 0x12000000 | (result << 5)) || read(offset + 4) !== 0xd65f03c0) {
            continue;
        }

        let range: { start: number; end: number };
        try {
            range = findRange({ start: code.address + offset, end: code.address + offset + 8 });
        } catch {
            continue;
        }
        const start = range.start - code.address;
        const end = range.end - code.address;
        if (start > offset || end < offset + 8 || end - start > 0x1000) {
            continue;
        }

        const targets = new Set<number>();
        for (let at = start; at < end; at += 4) {
            const target = branchTarget(at, read(at));
            if (target !== undefined) {
                targets.add(target);
            }
        }

        const visible = (at: number) =>
            is(read(at), 0xffffffe0, 0x52800020 | result) &&
            is(read(at + 4), 0xfc000000, 0x14000000) &&
            branchTarget(at + 4, read(at + 4)) === offset;
        const blocks = Array.from({ length: Math.max(0, (offset - start) / 4) }, (_, index) => start + index * 4);
        if (blocks.filter(at => at + 8 <= offset && visible(at)).length !== 1) {
            continue;
        }

        for (const at of blocks) {
            const sub = read(at);
            const index = register(sub);
            // SUB index, panel, #first; CMP index, #count; B.HS default
            if (
                !is(sub, 0xffc003ff, 0x51000000 | (register(sub, 5) << 5) | index) ||
                immediate(sub) !== first ||
                !is(read(at + 4), 0xffc003ff, 0x7100001f | (index << 5)) ||
                immediate(read(at + 4)) !== panels.length ||
                !is(read(at + 8), 0xff00001f, 0x54000002)
            ) {
                continue;
            }

            // The arm falls through to a jump that reaches the shared return.
            const arm = at + 12;
            const jump = arm + 4;
            if (arm + 12 > offset || isBranch(read(arm)) || !is(read(jump), 0xfc000000, 0x14000000)) {
                continue;
            }
            let destination = branchTarget(jump, read(jump));
            for (let hop = 0; hop < 3 && destination !== undefined && destination !== offset; hop++) {
                if (destination < 0 || destination > code.bytes.length - 8) {
                    destination = undefined;
                    break;
                }
                destination = branchTarget(destination, read(destination));
            }
            if (destination !== offset || targets.has(arm) || targets.has(jump)) {
                continue;
            }
            candidates.push({ offset: arm, word: 0x52800020 | result });
        }
    }

    return candidates.length === 1 ? candidates[0] : undefined;
}
