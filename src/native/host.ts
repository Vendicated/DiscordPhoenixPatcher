import { type Bytes, byteSequenceOffsets, utf8, view } from "../shared/binary.ts";
import { relativeRelocations } from "./elf-relocations.ts";
import { type readElf, unwindFunctionLookup } from "./elf.ts";
import { type CodeRange, type MappedSection, readNativeImage } from "./image.ts";
import { arm64References, x64References } from "./references.ts";
import { thumbFunctionLookup, thumbReferences } from "./thumb.ts";

type Elf = Pick<ReturnType<typeof readElf>, "is64Bit" | "dataSegments" | "relocations"> & {
    decodePointer?: (value: bigint) => number;
};

const experiment = "2026-11-phoenix-app-access";

export class MissingPhoenixHostExperimentError extends Error {
    constructor() {
        super(`Missing Phoenix host experiment ${experiment}.`);
    }
}

function experimentSlots(elf: Elf, rodata: MappedSection, relativeType: number | undefined, relocationLimit: number) {
    const name = utf8.encode(experiment);
    const strings = new Set<number>();
    for (const offset of byteSequenceOffsets(rodata.bytes, name)) {
        strings.add(rodata.address + offset);
    }
    if (!strings.size) {
        throw new MissingPhoenixHostExperimentError();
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

    const { format, image, text, constants } = readNativeImage(bytes);
    const machine = format === "PE" ? patch.peMachine : format === "Mach-O" ? patch.machOMachine : patch.machine;
    if (image.machine !== machine || image.is64Bit !== patch.is64Bit) {
        throw new Error(`Phoenix host ${format} architecture does not match ${abi}.`);
    }

    const code = image.section(text, true);
    const rodata = image.section(constants);
    let slots: Set<number>;
    let findFunction: (reference: CodeRange, patchSize: number) => number;
    if (format !== "ELF") {
        slots = experimentSlots({ ...image, relocations: [] }, rodata, undefined, 0);
        const findRange = image.functionLookup(code);
        findFunction = (reference, patchSize) => findRange(reference, patchSize).start - code.address;
    } else {
        // Bound packed relocations to one entry per four bytes of the host file.
        slots = experimentSlots(image, rodata, patch.relativeType, Math.floor(bytes.byteLength / 4));
        if (image.is64Bit) {
            const findRange = unwindFunctionLookup(image, code);
            findFunction = (reference, patchSize) => findRange(reference, patchSize).start - code.address;
        } else {
            findFunction = thumbFunctionLookup(image.section(".ARM.exidx"), code);
        }
    }
    let evaluator: number | undefined;
    for (const reference of patch.references(code, slots)) {
        let offset: number;
        try {
            offset = findFunction(reference, patch.returnTrue.length);
        } catch (error) {
            // A reference outside any known function cannot be the evaluator; ignore it.
            if (error instanceof Error && error.message.includes("no function boundary")) {
                continue;
            }
            throw error;
        }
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
    return {
        offset: code.bytes.byteOffset - bytes.byteOffset + evaluator,
        length: patch.returnTrue.length
    };
}
