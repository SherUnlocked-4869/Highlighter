#ifndef HIGHLIGHTER_DEVICE_BATTERY_SHA256_H
#define HIGHLIGHTER_DEVICE_BATTERY_SHA256_H

#include <stddef.h>

/* Minimal SHA-256 (FIPS 180-4) used to turn Octans' raw merge keys into opaque row ids,
 * matching native/device-battery/Protocol.cs which hashed the upstream key before it
 * crossed the pipe. */
void hdb_sha256(const unsigned char *data, size_t length, unsigned char out[32]);
/* Uppercase hex digest (64 chars + NUL). */
void hdb_sha256_hex(const char *utf8, char out[65]);

#endif /* HIGHLIGHTER_DEVICE_BATTERY_SHA256_H */
