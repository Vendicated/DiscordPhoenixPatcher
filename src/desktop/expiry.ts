import { readNativeImage } from "../native/image.ts";
import { type Bytes, byteSequenceOffsets, concat, uint32 } from "../shared/binary.ts";

// Both the next deadline and the current expiry state check the disabled flag at +0x11.
const x64Guards = {
    ELF: [
        [0x80, 0x7f, 0x11, 0, 0x74, 3, 0x31, 0xc0, 0xc3],
        [0x31, 0xc0, 0x80, 0x7e, 0x11, 0, 0x75, 0x1d, 0x0f, 0xb6, 0x4e, 0x12]
    ],
    PE: [
        [0x80, 0x79, 0x11, 0, 0x74, 6, 0x31, 0xc0, 0x4c, 0x89, 0xc2, 0xc3],
        [0x31, 0xc0, 0x80, 0x7a, 0x11, 0, 0x74, 6, 0x89, 1, 0x48, 0x89, 0xc8, 0xc3]
    ],
    "Mach-O": [
        [0x80, 0x7f, 0x11, 0, 0x74, 4, 0x31, 0xc0, 0x5d, 0xc3],
        [0x31, 0xc0, 0x80, 0x7e, 0x11, 0, 0x74, 7, 0x89, 7, 0x48, 0x89, 0xf8, 0x5d, 0xc3]
    ]
};

function arm64Guards(machO: boolean) {
    const zero = machO ? 0xd2800000 : 0xaa1f03e0; // mov x0, #0 or mov x0, xzr
    return [
        concat(...[0x39404409, 0x36000089, zero, 0xaa0903e1, 0xd65f03c0].map(uint32)),
        concat(...[0x39404409, 0x36000069, 0xb900011f, 0xd65f03c0].map(uint32))
    ];
}

// ARM64 materializes the millisecond constants with MOVZ/MOVK pairs.
function arm64Constant(value: number, register: number) {
    return concat(
        uint32(0x52800000 | ((value & 0xffff) << 5) | register),
        uint32(0x72a00000 | ((value >>> 16) << 5) | register)
    );
}

export function patchBuildExpiry(bytes: Bytes) {
    const { format, image, text } = readNativeImage(bytes);
    const code = image.section(text, true).bytes;
    const arm64 = [0xb7, 0xaa64, 0x0100000c].includes(image.machine);
    const week = 7 * 24 * 60 * 60 * 1000;
    const warning = arm64 ? arm64Constant(week, 10) : uint32(week);
    const guards = arm64 ? arm64Guards(format === "Mach-O") : x64Guards[format].map(bytes => new Uint8Array(bytes));
    const branches = guards.map((guard, index) => {
        const expiry = arm64 ? arm64Constant(2 * week, 9 + index) : uint32(2 * week);
        // The x64 state guard starts with xor eax, eax before the comparison.
        const branch = !arm64 && index === 1 ? 6 : 4;
        const matches = [];
        for (const offset of byteSequenceOffsets(code, guard)) {
            if (arm64 && offset % 4) {
                continue;
            }
            const body = code.subarray(offset, offset + 256);
            if (body[branch] === 0x75) {
                const target = branch + 2 + body[branch + 1];
                if (![0x89, 7, 0x48, 0x89, 0xf8, 0xc3].every((byte, i) => body[target + i] === byte)) {
                    continue;
                }
            }
            const [deadline] = byteSequenceOffsets(body, expiry);
            const [notice] = byteSequenceOffsets(body, warning);
            if (deadline !== undefined && notice !== undefined && deadline < notice) {
                matches.push(offset + branch);
            }
        }
        if (matches.length !== 1) {
            throw new Error("Could not uniquely identify the Phoenix build expiry checks.");
        }
        return matches[0];
    });

    // Take each function's existing disabled path. Only the ELF x64 state check jumps to it.
    for (const branch of branches) {
        if (arm64) {
            code.set(uint32(0xd503201f), branch);
        } else if (code[branch] === 0x75) {
            code[branch] = 0xeb;
        } else {
            code.set([0x90, 0x90], branch);
        }
    }
}
