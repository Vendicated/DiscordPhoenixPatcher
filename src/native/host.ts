import { type Bytes, byteSequenceOffsets, utf8, view } from "../shared/binary.ts";
import { relativeRelocations } from "./elf-relocations.ts";
import { type readElf, unwindFunctionLookup } from "./elf.ts";
import { type CodeRange, type MappedSection, readNativeImage } from "./image.ts";
import { arm64References, x64References } from "./references.ts";
import { thumbFunctionLookup, thumbReferences } from "./thumb.ts";

type Elf = Pick<ReturnType<typeof readElf>, "is64Bit" | "dataSegments" | "relocations"> & {
    decodePointer?: (value: bigint) => number;
};

// The gate moved from a shared experiment to a platform-specific one in 2.0.101024,
// so every experiment present in the host is patched.
const experiments = ["2026-11-phoenix-app-access", "2026-12-phoenix-app-access-desktop"];

// 2.0.101497 moved the gate to an account grant with the same names: client_access.rs
// looks the name up, tests the lookup for a grant and stores the access state as 0
// (denied) or 2 (granted).
const deniedState = 0x00;
const grantedState = 0x02;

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

function grantNames(constants: MappedSection) {
    const names = new Set<number>();
    for (const experiment of experiments) {
        for (const offset of byteSequenceOffsets(constants.bytes, utf8.encode(experiment))) {
            names.add(constants.address + offset);
        }
    }
    return names;
}

// CMP qword ptr [memory], -1
function compareWithMinusOne(bytes: Bytes, offset: number) {
    if (bytes[offset] < 0x48 || bytes[offset] > 0x4f || bytes[offset + 1] !== 0x83) {
        return;
    }
    const operand = bytes[offset + 2];
    const mode = operand >> 6;
    const rm = operand & 7;
    if (mode === 3 || (operand & 0x38) !== 0x38) {
        return;
    }

    let end = offset + 3;
    if (rm === 4) {
        end += mode === 0 && (bytes[end] & 7) === 5 ? 5 : 1;
    } else if (mode === 0 && rm === 5) {
        end += 4;
    }
    end += mode === 1 ? 1 : mode === 2 ? 4 : 0;
    return bytes[end] === 0xff ? end + 1 : undefined;
}

function jumpTarget(bytes: Bytes, offset: number) {
    if (bytes[offset] >= 0x70 && bytes[offset] <= 0x7f) {
        return offset + 2 + view(bytes).getInt8(offset + 1);
    }
    if (bytes[offset] === 0x0f && bytes[offset + 1] >= 0x80 && bytes[offset + 1] <= 0x8f) {
        return offset + 6 + view(bytes).getInt32(offset + 2, true);
    }
}

function writesState(bytes: Bytes, offset: number, state: number) {
    return bytes[offset] === 0xc6 && bytes[offset + 1] >> 6 === 0 && bytes[offset + 2] === state;
}

// The host stores the granted state behind a check for accounts that are allowed outright and
// consults the account grants otherwise. Dropping the branch that guards the granted store
// reports every account as granted.
function grantBypasses({ address, bytes }: MappedSection, names: Set<number>) {
    if (!names.size) {
        return [];
    }
    const data = view(bytes);
    const guards = new Set<number>();
    for (
        let index = bytes.indexOf(0x8d, 1);
        index > 0 && index <= bytes.length - 7;
        index = bytes.indexOf(0x8d, index + 1)
    ) {
        const start = index - 1;
        if ((bytes[start] & 0xf8) !== 0x48 || (bytes[index + 1] & 0xc7) !== 5) {
            continue;
        }
        if (!names.has(address + start + 7 + data.getInt32(index + 2, true))) {
            continue;
        }

        // The lookup is either a direct call or a GOT entry loaded by an indirect call.
        let call = start + 7;
        const last = Math.min(bytes.length - 6, start + 47);
        while (call < last && bytes[call] !== 0xe8 && (bytes[call] !== 0xff || bytes[call + 1] !== 0x15)) {
            call++;
        }
        if (call >= last) {
            continue;
        }
        const returned = call + (bytes[call] === 0xe8 ? 5 : 6);
        for (let comparison = returned; comparison < returned + 32; comparison++) {
            const end = compareWithMinusOne(bytes, comparison);
            if (end === undefined) {
                continue;
            }
            const denial = jumpTarget(bytes, end);
            if (denial === undefined || denial > bytes.length - 3 || !writesState(bytes, denial, deniedState)) {
                break;
            }

            const operand = bytes[denial + 1];
            const limit = Math.min(bytes.length - 3, denial + 0x800);
            for (let offset = Math.max(2, denial - 0x800); offset < limit; offset++) {
                if (offset === denial || bytes[offset + 1] !== operand || !writesState(bytes, offset, grantedState)) {
                    continue;
                }
                // Jcc that skips the granted store, which is entered once the branch is gone.
                const guard = offset - 2;
                const target = jumpTarget(bytes, guard);
                if (target !== undefined && target > offset + 2) {
                    guards.add(guard);
                }
                break;
            }
            break;
        }
    }
    return [...guards];
}

function arm64GrantBypasses(code: MappedSection, names: Set<number>) {
    if (!names.size) {
        return [];
    }
    const { address, bytes } = code;
    const data = view(bytes);
    const guards = new Set<number>();

    // MOVZ wN, #2; STRB wN, [xM]
    function isGrantedState(offset: number, register: number) {
        const move = data.getUint32(offset, true);
        const store = data.getUint32(offset + 4, true);
        return (
            (move & 0xffe00000) === 0x52800000 &&
            ((move >> 5) & 0xffff) === grantedState &&
            (store & 0xffc00000) === 0x39000000 &&
            ((store >> 5) & 31) === register &&
            (store & 31) === (move & 31)
        );
    }

    for (const reference of arm64References(code, names)) {
        let call = reference.end - address;
        const called = Math.min(call + 48, bytes.length - 4);
        while (call < called && (data.getUint32(call, true) & 0xfc000000) >>> 0 !== 0x94000000) {
            call += 4;
        }
        if (call >= called) {
            continue;
        }

        for (let cursor = call + 4; cursor < Math.min(call + 52, bytes.length - 8); cursor += 4) {
            // CMN xN, #1
            const compare = data.getUint32(cursor, true);
            if (
                (compare & 0xff800000) >>> 0 !== 0xb1000000 ||
                (compare & 31) !== 31 ||
                ((compare >> 10) & 0xfff) !== 1 ||
                ((compare >>> 22) & 3) !== 0
            ) {
                continue;
            }

            const branch = data.getUint32(cursor + 4, true);
            if ((branch & 0xff00001f) !== 0x54000000) {
                break;
            }
            const denial = cursor + 4 + ((((branch >> 5) & 0x7ffff) << 13) >> 13) * 4;
            const store = data.getUint32(denial, true);
            if ((store & 0xffc0001f) !== 0x3900001f) {
                break;
            }

            const register = (store >> 5) & 31;
            const granted: number[] = [];
            const limit = Math.min(bytes.length - 8, denial + 0x800);
            for (let offset = Math.max(0, denial - 0x800); offset < limit; offset += 4) {
                if (isGrantedState(offset, register)) {
                    granted.push(offset);
                }
            }
            if (granted.length === 1) {
                // B.cond that skips the granted store, which is entered once the branch is gone.
                const guard = granted[0] - 4;
                const skip = data.getUint32(guard, true);
                const target = guard + ((((skip >> 5) & 0x7ffff) << 13) >> 13) * 4;
                if ((skip & 0xff000010) === 0x54000000 && target > granted[0] + 8) {
                    guards.add(guard);
                }
            }
            break;
        }
    }
    return [...guards];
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
    // Android hosts still carry the gate as an experiment; desktop hosts use the account grant.
    if (format === "ELF" && abi !== "x86_64") {
        // Bound packed relocations to one entry per four bytes of the host file.
        const relocationLimit = Math.floor(bytes.byteLength / 4);
        const slotsFor = (experiment: string) =>
            experimentSlots(image, rodata, patch.relativeType, relocationLimit, experiment);
        let findFunction: (reference: CodeRange, patchSize: number) => number;
        if (image.is64Bit) {
            const findRange = unwindFunctionLookup(image, code);
            findFunction = (reference, patchSize) => findRange(reference, patchSize).start - code.address;
        } else {
            findFunction = thumbFunctionLookup(image.section(".ARM.exidx"), code);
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

        if (evaluators.size) {
            // Rust returns Some(true) as 1 in the low byte of the return register.
            for (const evaluator of evaluators) {
                code.bytes.set(patch.returnTrue, evaluator);
            }
            return {
                offsets: [...evaluators].map(evaluator => code.bytes.byteOffset - bytes.byteOffset + evaluator),
                length: patch.returnTrue.length
            };
        }
    }

    const names = grantNames(rodata);
    if (abi === "x86_64") {
        const guards = grantBypasses(code, names);
        if (guards.length) {
            for (const guard of guards) {
                code.bytes[guard] = 0x90;
                code.bytes[guard + 1] = 0x90;
            }
            return {
                offsets: guards.map(guard => code.bytes.byteOffset - bytes.byteOffset + guard),
                length: 2
            };
        }
    } else if (abi === "arm64-v8a") {
        const guards = arm64GrantBypasses(code, names);
        if (guards.length) {
            const data = view(code.bytes);
            for (const guard of guards) {
                data.setUint32(guard, 0xd503201f, true);
            }
            return {
                offsets: guards.map(guard => code.bytes.byteOffset - bytes.byteOffset + guard),
                length: 4
            };
        }
    }

    throw new Error(`No Phoenix host function references ${experiments.join(" or ")} for ${abi}.`);
}
