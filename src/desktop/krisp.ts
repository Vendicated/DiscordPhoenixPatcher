import { readNativeImage } from "../native/image.ts";
import {
    arm64DirectBranchTarget,
    arm64PcRelativeAddress,
    arm64References,
    x64References
} from "../native/references.ts";
import { type Bytes, byteSequenceOffsets, text, utf8, view } from "../shared/binary.ts";

const requirement = utf8.encode("anchor apple generic and certificate 1");
const checkedImport = "_SecStaticCodeCheckValidity";
const arm64 = 0x0100000c;
const x64 = 0x01000007;

type Segment = { address: number; fileOffset: number; fileSize: number };

function readString(bytes: Bytes, offset: number) {
    const end = bytes.indexOf(0, offset);
    return text.decode(bytes.subarray(offset, end < 0 ? undefined : end));
}

function readSegments(bytes: Bytes) {
    const data = view(bytes);
    const segments: Segment[] = [];
    let fixups = 0;
    let command = 32;
    for (let index = data.getUint32(16, true); index > 0; index--) {
        const type = data.getUint32(command, true);
        const size = data.getUint32(command + 4, true);
        if (type === 0x19) {
            segments.push({
                address: Number(data.getBigUint64(command + 24, true)),
                fileOffset: Number(data.getBigUint64(command + 40, true)),
                fileSize: Number(data.getBigUint64(command + 48, true))
            });
        } else if (type === 0x80000034) {
            fixups = data.getUint32(command + 8, true);
        }
        command += size;
    }
    return { segments, fixups };
}

function chainedBindings(bytes: Bytes) {
    const { segments, fixups } = readSegments(bytes);
    const bindings = new Map<number, string>();
    if (!fixups) {
        return bindings;
    }

    const data = view(bytes);
    const startsOffset = data.getUint32(fixups + 4, true);
    const importsOffset = data.getUint32(fixups + 8, true);
    const symbolsOffset = data.getUint32(fixups + 12, true);
    const importsCount = data.getUint32(fixups + 16, true);
    const importsFormat = data.getUint32(fixups + 20, true);
    if (importsFormat !== 1 && importsFormat !== 2) {
        throw new Error("Unsupported Mach-O chained import format.");
    }

    const stride = importsFormat === 2 ? 8 : 4;
    const imports: string[] = [];
    for (let index = 0; index < importsCount; index++) {
        const value = data.getUint32(fixups + importsOffset + index * stride, true);
        const nameOffset = (value >>> 9) & 0x7fffff;
        imports.push(readString(bytes, fixups + symbolsOffset + nameOffset));
    }

    function fileOffset(address: number) {
        const segment = segments.find(
            segment => address >= segment.address && address < segment.address + segment.fileSize
        );
        if (!segment) {
            throw new Error("Mach-O chained fixup points outside the image.");
        }
        return segment.fileOffset + address - segment.address;
    }

    const starts = fixups + startsOffset;
    for (let segmentIndex = 0; segmentIndex < data.getUint32(starts, true); segmentIndex++) {
        const info = data.getUint32(starts + 4 + segmentIndex * 4, true);
        if (!info) {
            continue;
        }
        const infoStart = starts + info;
        const pageSize = data.getUint16(infoStart + 4, true);
        const pointerFormat = data.getUint16(infoStart + 6, true);
        if (pointerFormat !== 2 && pointerFormat !== 6) {
            throw new Error("Unsupported Mach-O chained pointer format.");
        }
        const segmentOffset = Number(data.getBigUint64(infoStart + 8, true));
        const pageCount = data.getUint16(infoStart + 20, true);
        for (let page = 0; page < pageCount; page++) {
            const pageStart = data.getUint16(infoStart + 22 + page * 2, true);
            if (pageStart === 0xffff) {
                continue;
            }
            if (pageStart >= 0x8000) {
                throw new Error("Unsupported Mach-O multi-start chained fixup page.");
            }
            for (let offset = pageStart; ;) {
                const address = segmentOffset + page * pageSize + offset;
                const value = data.getBigUint64(fileOffset(address), true);
                if (value >> 63n) {
                    const name = imports[Number(value & 0xffffffn)];
                    if (name) {
                        bindings.set(address, name);
                    }
                }
                const next = Number((value >> 51n) & 0xfffn);
                if (!next) {
                    break;
                }
                offset += next * 4;
            }
        }
    }
    return bindings;
}

function securityStubs(bytes: Bytes, image: ReturnType<typeof readNativeImage>["image"]) {
    const bindings = chainedBindings(bytes);
    const slots = new Set<number>();
    for (const [address, name] of bindings) {
        if (name === checkedImport) {
            slots.add(address);
        }
    }
    if (!slots.size) {
        throw new Error(`Missing ${checkedImport} import.`);
    }

    const stubs = image.section("__TEXT,__stubs");
    const data = view(stubs.bytes);
    const addresses = new Set<number>();
    if (image.machine === arm64) {
        for (let offset = 0; offset + 12 <= stubs.bytes.length; offset += 12) {
            const first = data.getUint32(offset, true);
            const second = data.getUint32(offset + 4, true);
            if ((first & 0x9f000000) >>> 0 !== 0x90000000 || (second & 0xffc00000) >>> 0 !== 0xf9400000) {
                continue;
            }
            const page = arm64PcRelativeAddress(first, stubs.address + offset);
            const target = page + ((second >>> 10) & 0xfff) * 8;
            if (slots.has(target)) {
                addresses.add(stubs.address + offset);
            }
        }
    } else {
        for (let offset = 0; offset + 6 <= stubs.bytes.length; offset += 6) {
            if (stubs.bytes[offset] !== 0xff || stubs.bytes[offset + 1] !== 0x25) {
                continue;
            }
            const target = stubs.address + offset + 6 + data.getInt32(offset + 2, true);
            if (slots.has(target)) {
                addresses.add(stubs.address + offset);
            }
        }
    }
    if (!addresses.size) {
        throw new Error(`Missing ${checkedImport} stub.`);
    }
    return addresses;
}

export function patchKrispHostCheck(bytes: Bytes) {
    const { format, image, text: textSection, constants } = readNativeImage(bytes);
    if (format !== "Mach-O") {
        throw new Error("The Krisp host check patch requires a Mach-O library.");
    }
    if (image.machine !== arm64 && image.machine !== x64) {
        throw new Error("Unsupported Mach-O architecture for the Krisp host check.");
    }

    const code = image.section(textSection, true);
    const strings = image.section(constants);
    const requirementOffset = [...byteSequenceOffsets(strings.bytes, requirement)];
    if (requirementOffset.length !== 1) {
        throw new Error("Could not locate the Krisp host check requirement.");
    }
    const requirementAddress = strings.address + requirementOffset[0];

    const refs = image.machine === arm64 ? arm64References : x64References;
    const references = [...refs(code, new Set([requirementAddress]))];
    if (!references.length) {
        throw new Error("Could not locate the Krisp host check function.");
    }

    const stubs = securityStubs(bytes, image);
    const lookup = image.functionLookup(code);
    const calls: number[] = [];
    const data = view(code.bytes);
    for (const reference of references) {
        const range = lookup(reference);
        if (image.machine === arm64) {
            for (let address = range.start; address + 4 <= range.end; address += 4) {
                const instruction = data.getUint32(address - code.address, true);
                if ((instruction & 0xfc000000) >>> 0 !== 0x94000000) {
                    continue;
                }
                if (stubs.has(arm64DirectBranchTarget(instruction, address))) {
                    calls.push(address);
                }
            }
        } else {
            for (let address = range.start; address + 5 <= range.end; address++) {
                const offset = address - code.address;
                if (data.getUint8(offset) !== 0xe8) {
                    continue;
                }
                if (stubs.has(address + 5 + data.getInt32(offset + 1, true))) {
                    calls.push(address);
                }
            }
        }
    }
    if (calls.length !== 1) {
        throw new Error("Could not uniquely identify the Krisp host check call.");
    }

    const call = calls[0] - code.address;
    if (image.machine === arm64) {
        data.setUint32(call, 0x52800000, true);
    } else {
        code.bytes.set([0x31, 0xc0, 0x90, 0x90, 0x90], call);
    }
    return { offset: code.bytes.byteOffset - bytes.byteOffset + call, length: image.machine === arm64 ? 4 : 5 };
}
