import { type Bytes, utf8, view } from "./binary.ts";
import { relativeRelocations } from "./elf-relocations.ts";
import { readElf } from "./elf.ts";
import { readMachO } from "./macho.ts";
import { thumbFunctionLookup, thumbReferences } from "./native-thumb.ts";
import { readPe } from "./pe.ts";

type Elf = Pick<ReturnType<typeof readElf>, "is64Bit" | "dataSegments" | "relocations"> & {
    decodePointer?: (value: bigint) => number;
};
type Section = ReturnType<ReturnType<typeof readElf>["section"]>;
type CodeRange = { start: number; end: number };

const experiment = "2026-11-phoenix-app-access";

function experimentSlots(elf: Elf, rodata: Section, relativeType: number | undefined, relocationLimit: number) {
    const name = utf8.encode(experiment);
    const strings = new Set<number>();
    for (let index = rodata.bytes.indexOf(name[0]); index >= 0; index = rodata.bytes.indexOf(name[0], index + 1)) {
        if (name.every((byte, offset) => rodata.bytes[index + offset] === byte)) {
            strings.add(rodata.address + index);
        }
    }
    if (!strings.size) {
        throw new Error(`Missing Phoenix host experiment ${experiment}.`);
    }

    const width = elf.is64Bit ? 8 : 4;
    const slots = new Set<number>();
    const segments = elf.dataSegments.map(segment => ({ address: segment.address, data: view(segment.bytes) }));

    function hasExperimentLength(data: DataView, offset: number) {
        return (
            data.getUint32(offset + width, true) === name.length &&
            (!elf.is64Bit || data.getUint32(offset + width + 4, true) === 0)
        );
    }

    for (const { address, data } of segments) {
        const alignment = (width - (address % width)) % width;
        for (let offset = alignment; offset <= data.byteLength - 2 * width; offset += width) {
            if (!hasExperimentLength(data, offset)) {
                continue;
            }
            const value = elf.is64Bit ? data.getBigUint64(offset, true) : BigInt(data.getUint32(offset, true));
            const pointer = elf.decodePointer ? elf.decodePointer(value) : Number(value);
            if (strings.has(pointer)) {
                slots.add(address + offset);
            }
        }
    }

    // ELF64 RELA stores some pointers only as relocation addends.
    if (relativeType !== undefined) {
        for (const { address, addend } of relativeRelocations(elf.relocations, relativeType, relocationLimit)) {
            if (!strings.has(addend) || address % width !== 0) {
                continue;
            }
            const mapped = segments.some(segment => {
                const offset = address - segment.address;
                return (
                    offset >= 0 &&
                    offset <= segment.data.byteLength - 2 * width &&
                    hasExperimentLength(segment.data, offset)
                );
            });
            if (mapped) {
                slots.add(address);
            }
        }
    }

    if (!slots.size) {
        throw new Error(`Missing Phoenix host table for experiment ${experiment}.`);
    }
    return slots;
}

function* arm64References({ address, bytes }: Section, slots: Set<number>) {
    const code = view(bytes);
    for (let offset = 0; offset <= code.byteLength - 8; offset += 4) {
        const instruction = code.getUint32(offset, true);
        if ((instruction & 0x9f000000) >>> 0 !== 0x90000000) {
            continue;
        }

        // ADRP forms the page address. A nearby ADD or LDR supplies the offset.
        const immediate = ((instruction >>> 5) & 0x7ffff) * 4 + ((instruction >>> 29) & 3);
        const pc = address + offset;
        const page = pc - (pc % 4096) + ((immediate << 11) >> 11) * 4096;
        const register = instruction & 31;
        const end = Math.min(offset + 16, code.byteLength - 4);
        for (let next = offset + 4; next <= end; next += 4) {
            const partner = code.getUint32(next, true);
            if (((partner >>> 5) & 31) !== register) {
                continue;
            }

            const displacement = (partner >>> 10) & 0xfff;
            const opcode = (partner & 0xffc00000) >>> 0;
            if (
                (opcode === 0x91000000 && slots.has(page + displacement)) ||
                (opcode === 0xf9400000 && slots.has(page + displacement * 8))
            ) {
                yield { start: pc, end: address + next + 4 };
                break;
            }
        }
    }
}

function* x64References({ address, bytes }: Section, slots: Set<number>) {
    const code = view(bytes);
    for (let offset = 0; offset <= bytes.length - 7; offset++) {
        const prefix = bytes[offset];
        const opcode = bytes[offset + 1];
        const modRM = bytes[offset + 2];
        if ((prefix !== 0x48 && prefix !== 0x4c) || (opcode !== 0x8b && opcode !== 0x8d) || (modRM & 0xc7) !== 5) {
            continue;
        }

        // RIP-relative MOV or LEA addresses are based on the next instruction.
        const pc = address + offset;
        if (slots.has(pc + 7 + code.getInt32(offset + 3, true))) {
            yield { start: pc, end: pc + 7 };
        }
    }
}

function unwindFunctionLookup(elf: ReturnType<typeof readElf>, code: Section) {
    const table = elf.section(".eh_frame_hdr");
    const entries = view(table.bytes);
    const codeEnd = code.address + code.bytes.length;
    const entrySize = 8;

    // DWARF version 1 with a PC-relative frame pointer and data-relative signed table offsets.
    if (entries.byteLength < 12 || entries.getUint32(0) !== 0x011b033b) {
        throw new Error("Unsupported Phoenix host .eh_frame_hdr encoding.");
    }
    const count = entries.getUint32(8, true);
    if (count > (entries.byteLength - 12) / entrySize) {
        throw new Error("Truncated Phoenix host .eh_frame_hdr.");
    }

    const frame = elf.section(".eh_frame");
    const frameData = view(frame.bytes);
    function startAt(index: number) {
        return table.address + entries.getInt32(12 + index * entrySize, true);
    }

    function endAt(index: number, start: number) {
        const address = table.address + entries.getInt32(16 + index * entrySize, true);
        const offset = address - frame.address;
        if (offset < 0 || offset > frameData.byteLength - 16) {
            throw new Error("Phoenix host function has no .eh_frame record.");
        }
        const size = frameData.getUint32(offset, true);
        const initialLocation = address + 8 + frameData.getInt32(offset + 8, true);
        const length = frameData.getInt32(offset + 12, true);
        if (size < 12 || size > frameData.byteLength - offset - 4 || initialLocation !== start || length <= 0) {
            throw new Error("Unsupported Phoenix host .eh_frame function record.");
        }
        return start + length;
    }

    return (reference: CodeRange, patchSize: number) => {
        let low = 0;
        let high = count;
        while (low < high) {
            const middle = Math.floor((low + high) / 2);
            if (startAt(middle) <= reference.start) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }

        const index = low - 1;
        if (index < 0) {
            throw new Error("Phoenix host experiment reference has no function boundary.");
        }
        const start = startAt(index);
        const end = endAt(index, start);
        if (start < code.address || end > codeEnd || reference.end > end || start + patchSize > end) {
            throw new Error("Phoenix host experiment reference is outside a patchable function.");
        }
        return start - code.address;
    };
}

const patches = new Map([
    [
        "arm64-v8a",
        {
            machine: 0xb7,
            peMachine: 0xaa64,
            machOMachine: 0x0100000c,
            is64Bit: true,
            relativeType: 1027,
            references: arm64References,
            returnTrue: [0x20, 0x00, 0x80, 0x52, 0xc0, 0x03, 0x5f, 0xd6]
        }
    ],
    [
        "armeabi-v7a",
        {
            machine: 0x28,
            peMachine: undefined,
            machOMachine: undefined,
            is64Bit: false,
            relativeType: undefined,
            references: thumbReferences,
            returnTrue: [0x01, 0x20, 0x70, 0x47]
        }
    ],
    [
        "x86_64",
        {
            machine: 0x3e,
            peMachine: 0x8664,
            machOMachine: 0x01000007,
            is64Bit: true,
            relativeType: 8,
            references: x64References,
            returnTrue: [0xb0, 0x01, 0xc3]
        }
    ]
]);

export function patchPhoenixHost(bytes: Bytes, abi: string) {
    const patch = patches.get(abi);
    if (!patch) {
        throw new Error("Unsupported Phoenix host architecture: " + abi);
    }

    let code: Section;
    let slots: Set<number>;
    let findFunction: (reference: CodeRange, patchSize: number) => number;
    if (bytes[0] === 0x4d && bytes[1] === 0x5a) {
        const pe = readPe(bytes);
        if (pe.machine !== patch.peMachine) {
            throw new Error("Phoenix host PE architecture does not match " + abi + ".");
        }
        code = pe.section(".text", true);
        // PE stores absolute pointers in the image, so no relocation addends are needed.
        slots = experimentSlots({ ...pe, relocations: [] }, pe.section(".rdata"), undefined, 0);
        findFunction = pe.functionLookup(code);
    } else if (view(bytes).getUint32(0, true) === 0xfeedfacf) {
        const macho = readMachO(bytes);
        if (macho.machine !== patch.machOMachine) {
            throw new Error("Phoenix host Mach-O architecture does not match " + abi + ".");
        }
        code = macho.section("__TEXT,__text", true);
        slots = experimentSlots({ ...macho, relocations: [] }, macho.section("__TEXT,__const"), undefined, 0);
        findFunction = macho.functionLookup(code);
    } else {
        const elf = readElf(bytes);
        if (elf.machine !== patch.machine || elf.is64Bit !== patch.is64Bit) {
            throw new Error("Phoenix host ELF architecture does not match " + abi + ".");
        }
        code = elf.section(".text", true);
        // Bound packed relocations to one entry per four bytes of the host file.
        slots = experimentSlots(elf, elf.section(".rodata"), patch.relativeType, Math.floor(bytes.byteLength / 4));
        findFunction = elf.is64Bit
            ? unwindFunctionLookup(elf, code)
            : thumbFunctionLookup(elf.section(".ARM.exidx"), code);
    }
    let evaluator: number | undefined;
    for (const reference of patch.references(code, slots)) {
        const offset = findFunction(reference, patch.returnTrue.length);
        if (evaluator !== undefined && evaluator !== offset) {
            throw new Error(`Multiple Phoenix host functions reference ${experiment} for ${abi}.`);
        }
        evaluator = offset;
    }
    if (evaluator === undefined) {
        throw new Error(`No Phoenix host function references ${experiment} for ${abi}.`);
    }

    // Rust returns Some(true) as 1 in the low byte of the return register.
    code.bytes.set(patch.returnTrue, evaluator);
}
