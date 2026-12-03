/* Minimal SHA-256 implementation (FIPS 180-4). */
#include "sha256.h"

#include <string.h>

typedef struct {
    unsigned int state[8];
    unsigned long long bit_count;
    unsigned char block[64];
    size_t block_length;
} sha256_ctx;

static unsigned int rotr(unsigned int value, unsigned int count) {
    return (value >> count) | (value << (32u - count));
}

static const unsigned int kRoundConstants[64] = {
    0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u,
    0x923f82a4u, 0xab1c5ed5u, 0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u,
    0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u, 0xe49b69c1u, 0xefbe4786u,
    0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
    0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u,
    0x06ca6351u, 0x14292967u, 0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u,
    0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u, 0xa2bfe8a1u, 0xa81a664bu,
    0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
    0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au,
    0x5b9cca4fu, 0x682e6ff3u, 0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u,
    0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u
};

static void sha256_init(sha256_ctx *ctx) {
    static const unsigned int initial[8] = {
        0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
        0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u
    };
    memcpy(ctx->state, initial, sizeof(initial));
    ctx->bit_count = 0;
    ctx->block_length = 0;
}

static void sha256_transform(sha256_ctx *ctx, const unsigned char block[64]) {
    unsigned int w[64];
    for (int i = 0; i < 16; ++i) {
        w[i] = ((unsigned int)block[i * 4] << 24) |
               ((unsigned int)block[i * 4 + 1] << 16) |
               ((unsigned int)block[i * 4 + 2] << 8) |
               (unsigned int)block[i * 4 + 3];
    }
    for (int i = 16; i < 64; ++i) {
        unsigned int s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
        unsigned int s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    unsigned int a = ctx->state[0], b = ctx->state[1], c = ctx->state[2], d = ctx->state[3];
    unsigned int e = ctx->state[4], f = ctx->state[5], g = ctx->state[6], h = ctx->state[7];
    for (int i = 0; i < 64; ++i) {
        unsigned int s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        unsigned int ch = (e & f) ^ ((~e) & g);
        unsigned int temp1 = h + s1 + ch + kRoundConstants[i] + w[i];
        unsigned int s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        unsigned int maj = (a & b) ^ (a & c) ^ (b & c);
        unsigned int temp2 = s0 + maj;
        h = g;
        g = f;
        f = e;
        e = d + temp1;
        d = c;
        c = b;
        b = a;
        a = temp1 + temp2;
    }
    ctx->state[0] += a;
    ctx->state[1] += b;
    ctx->state[2] += c;
    ctx->state[3] += d;
    ctx->state[4] += e;
    ctx->state[5] += f;
    ctx->state[6] += g;
    ctx->state[7] += h;
}

static void sha256_update(sha256_ctx *ctx, const unsigned char *data, size_t length) {
    ctx->bit_count += (unsigned long long)length * 8u;
    for (size_t i = 0; i < length; ++i) {
        ctx->block[ctx->block_length++] = data[i];
        if (ctx->block_length == 64) {
            sha256_transform(ctx, ctx->block);
            ctx->block_length = 0;
        }
    }
}

static void sha256_final(sha256_ctx *ctx, unsigned char out[32]) {
    unsigned long long bit_count = ctx->bit_count;
    ctx->block[ctx->block_length++] = 0x80u;
    if (ctx->block_length > 56) {
        while (ctx->block_length < 64) ctx->block[ctx->block_length++] = 0;
        sha256_transform(ctx, ctx->block);
        ctx->block_length = 0;
    }
    while (ctx->block_length < 56) ctx->block[ctx->block_length++] = 0;
    for (int i = 7; i >= 0; --i) {
        ctx->block[ctx->block_length++] = (unsigned char)((bit_count >> (i * 8)) & 0xFFu);
    }
    sha256_transform(ctx, ctx->block);
    for (int i = 0; i < 8; ++i) {
        out[i * 4] = (unsigned char)(ctx->state[i] >> 24);
        out[i * 4 + 1] = (unsigned char)(ctx->state[i] >> 16);
        out[i * 4 + 2] = (unsigned char)(ctx->state[i] >> 8);
        out[i * 4 + 3] = (unsigned char)ctx->state[i];
    }
}

void hdb_sha256(const unsigned char *data, size_t length, unsigned char out[32]) {
    sha256_ctx ctx;
    sha256_init(&ctx);
    sha256_update(&ctx, data, length);
    sha256_final(&ctx, out);
}

void hdb_sha256_hex(const char *utf8, char out[65]) {
    static const char kHex[] = "0123456789ABCDEF";
    unsigned char digest[32];
    size_t length = utf8 ? strlen(utf8) : 0;
    hdb_sha256((const unsigned char *)utf8, length, digest);
    for (int i = 0; i < 32; ++i) {
        out[i * 2] = kHex[digest[i] >> 4];
        out[i * 2 + 1] = kHex[digest[i] & 0x0Fu];
    }
    out[64] = '\0';
}
