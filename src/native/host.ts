import { type Bytes, byteSequenceOffsets, utf8, view } from "../shared/binary.ts";
import { relativeRelocations } from "./elf-relocations.ts";
import { arm64FunctionLookup, type readElf, unwindFunctionLookup } from "./elf.ts";
import { type CodeRange, type MappedSection, readNativeImage } from "./image.ts";
import { arm64References, x64References } from "./references.ts";
import { thumbFunctionLookup, thumbReferences } from "./thumb.ts";

type Elf = Pick<ReturnType<typeof readElf>, "is64Bit" | "dataSegments" | "relocations"> & {
    decodePointer?: (value: bigint) => number;
};

// The gate moved from a shared experiment to a platform-specific one in 2.0.101024,
// so every experiment present in the host is patched.
const experiments = ["2026-11-phoenix-app-access", "2026-12-phoenix-app-access-desktop"];

export class MissingPhoenixHostExperimentError extends Error {
    constructor() {
        super(`Missing Phoenix host experiment ${experiments.join(" or ")}.`);
    }
}

function experimentSlots(
    elf: Elf,
    rodata: MappedSection,
    relativeType: number | undefined,
    relocationLimit: number,
    experiment: string
) {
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

    // Some builds reach the experiment definition through a pointer table such as the GOT,
    // so follow one level of indirection and let the reference scan see those loads too.
    const definitions = new Set(slots);
    if (relativeType === undefined || !elf.is64Bit) {
        for (const { address, data } of segments) {
            const alignment = (width - (address % width)) % width;
            for (let offset = alignment; offset <= data.byteLength - width; offset += width) {
                const value = elf.is64Bit ? data.getBigUint64(offset, true) : BigInt(data.getUint32(offset, true));
                const pointer = elf.decodePointer ? elf.decodePointer(value) : Number(value);
                if (definitions.has(pointer)) {
                    slots.add(address + offset);
                }
            }
        }
    } else {
        for (const { address, addend } of relativeRelocations(elf.relocations, relativeType, relocationLimit)) {
            if (definitions.has(addend) && address % width === 0) {
                slots.add(address);
            }
        }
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

function isArm64DirectCallArg(words: DataView, codeAddress: number, reference: CodeRange, length: number) {
    const destReg = words.getUint32(reference.end - 4 - codeAddress, true) & 31;
    if (destReg !== 1) {
        return false;
    }
    const start = reference.end - codeAddress;
    const limit = Math.min(start + 32, words.byteLength);
    let passedLength = false;
    for (let offset = start; offset < limit; offset += 4) {
        const insn = words.getUint32(offset, true);
        if ((insn & 0xffe0001f) >>> 0 === 0x52800002 && ((insn >>> 5) & 0xffff) === length) {
            passedLength = true;
        } else if (insn >>> 26 === 0x25 || insn >>> 26 === 0x05) {
            return passedLength;
        } else if (insn === 0xd65f03c0) {
            return false;
        }
    }
    return false;
}

function isArm64GateEvaluator(
    words: DataView,
    codeAddress: number,
    range: CodeRange,
    reference: CodeRange,
    length: number
) {
    if (isArm64DirectCallArg(words, codeAddress, reference, length)) {
        return false;
    }
    const start = range.start - codeAddress;
    const limit = Math.min(start + 64, range.end - codeAddress);
    for (let offset = start; offset < limit; offset += 4) {
        const insn = words.getUint32(offset, true);
        if ((insn & 0xffffffe0) >>> 0 === 0xaa0803e0) {
            return false; // MOV Xd, X8 (indirect sret pointer)
        }
        if (insn === 0xd65f03c0 || insn >>> 26 === 0x25 || insn >>> 26 === 0x05) {
            break;
        }
        if ((insn & 31) === 8 && (insn >>> 24 === 0xf9 || insn >>> 24 === 0x90 || insn >>> 24 === 0x91)) {
            break;
        }
    }
    return true;
}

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
    let slotsFor: (experiment: string) => Set<number>;
    let findRangeForElfArm64: ((reference: CodeRange, patchSize?: number) => CodeRange) | undefined;
    let findFunction: (reference: CodeRange, patchSize: number) => number;
    if (format !== "ELF") {
        const host = { ...image, relocations: [] };
        slotsFor = experiment => experimentSlots(host, rodata, undefined, 0, experiment);
        const findRange = image.functionLookup(code);
        findFunction = (reference, patchSize) => {
            try {
                return findRange(reference, patchSize).start - code.address;
            } catch (error) {
                if (format !== "PE" || !(error instanceof Error) || !error.message.includes("no function boundary")) {
                    throw error;
                }
                // Tiny PE leaf stubs (lea + jmp) have no unwind record. Bound them by int3 padding.
                const bytes = code.bytes;
                const ref = reference.start - code.address;
                const refEnd = reference.end - code.address;
                let begin = ref;
                while (begin > 0 && ref - begin < 64 && bytes[begin - 1] !== 0xcc) {
                    begin--;
                }
                let end = refEnd;
                while (end < bytes.length && end - refEnd < 64 && bytes[end] !== 0xcc) {
                    end++;
                }
                if ((begin > 0 && bytes[begin - 1] !== 0xcc) || bytes[end] !== 0xcc || end - begin < patchSize) {
                    throw error;
                }
                return begin;
            }
        };
    } else {
        // Bound packed relocations to one entry per four bytes of the host file.
        const relocationLimit = Math.floor(bytes.byteLength / 4);
        slotsFor = experiment => experimentSlots(image, rodata, patch.relativeType, relocationLimit, experiment);
        if (image.is64Bit) {
            const findRange =
                abi === "arm64-v8a" ? arm64FunctionLookup(image, code) : unwindFunctionLookup(image, code);
            if (abi === "arm64-v8a") {
                findRangeForElfArm64 = findRange;
            }
            findFunction = (reference, patchSize) => findRange(reference, patchSize).start - code.address;
        } else {
            findFunction = thumbFunctionLookup(image.section(".ARM.exidx"), code);
        }
    }

    const evaluators = new Set<number>();
    let present = false;
    for (const experiment of experiments) {
        let slots: Set<number>;
        try {
            slots = slotsFor(experiment);
        } catch (error) {
            // Builds older than the experiment simply do not carry it.
            if (error instanceof MissingPhoenixHostExperimentError) {
                continue;
            }
            throw error;
        }
        present = true;
        for (const reference of patch.references(code, slots)) {
            evaluators.add(findFunction(reference, patch.returnTrue.length));
        }
    }
    if (!present) {
        throw new MissingPhoenixHostExperimentError();
    }

    // Fall back to inline .rodata string loads when table slots have no code references.
    if (!evaluators.size && findRangeForElfArm64) {
        const words = view(code.bytes);
        const perExperiment: Set<number>[] = [];
        for (const experiment of experiments) {
            const name = utf8.encode(experiment);
            const strings = new Set(
                Array.from(byteSequenceOffsets(rodata.bytes, name), offset => rodata.address + offset)
            );
            if (!strings.size) {
                continue;
            }
            const candidates = new Set<number>();
            for (const reference of patch.references(code, strings)) {
                const range = findRangeForElfArm64(reference, patch.returnTrue.length);
                if (isArm64GateEvaluator(words, code.address, range, reference, name.length)) {
                    candidates.add(range.start - code.address);
                }
            }
            if (candidates.size) {
                perExperiment.push(candidates);
            }
        }
        if (perExperiment.length) {
            const shared = perExperiment.reduce(
                (common, set) => new Set([...common].filter(offset => set.has(offset)))
            );
            const selected = shared.size ? shared : new Set(perExperiment.flatMap(set => [...set]));
            for (const offset of selected) {
                evaluators.add(offset);
            }
        }
    }

    if (!evaluators.size) {
        throw new Error(`No Phoenix host function references ${experiments.join(" or ")} for ${abi}.`);
    }

    // Rust returns Some(true) as 1 in the low byte of the return register.
    for (const evaluator of evaluators) {
        code.bytes.set(patch.returnTrue, evaluator);
    }
    return {
        offsets: [...evaluators].map(evaluator => code.bytes.byteOffset - bytes.byteOffset + evaluator),
        length: patch.returnTrue.length
    };
}
