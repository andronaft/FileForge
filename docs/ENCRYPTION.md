# The `.ffenc` format

FileForge's **Encrypt files** tool writes `.ffenc` files; **Decrypt files** reads them. The format is small and
documented here so that an encrypted file never depends on FileForge: [`scripts/ffdecrypt.py`](../scripts/ffdecrypt.py)
opens it with Python and the [`cryptography`](https://pypi.org/project/cryptography/) package.

```bash
pip install cryptography
python3 scripts/ffdecrypt.py contract.pdf.ffenc
```

Everything is done with the browser's own [Web Crypto](https://developer.mozilla.org/docs/Web/API/SubtleCrypto); no
cryptography code is shipped with FileForge.

## Layout

| Offset | Size | Field |
| --- | --- | --- |
| 0 | 6 | Magic `FFENC1` (ASCII) |
| 6 | 1 | Key derivation: `1` = PBKDF2-HMAC-SHA256 |
| 7 | 1 | Chunk size as a power of two (`22` = 4 MiB; readers accept 10–24) |
| 8 | 4 | PBKDF2 iterations, unsigned big-endian (`600000`; readers accept 100,000–10,000,000) |
| 12 | 16 | Salt, random |
| 28 | 8 | Nonce prefix, random |
| 36 | 4 | Length *M* of the sealed metadata, unsigned big-endian |
| 40 | *M* | Sealed metadata (chunk 0) |
| 40 + *M* | … | Sealed chunks 1, 2, 3 … |

The first 36 bytes are the **header**.

## Key

`key = PBKDF2-HMAC-SHA256(password, salt, iterations, 32 bytes)`, where the password is the UTF-8 encoding of its
Unicode NFC form (so "é" typed as one character or as e + accent gives the same key).

## Sealing

Every piece *n* (0 for the metadata, then 1, 2, … for the file) is sealed with **AES-256-GCM** (16-byte tag appended):

- nonce: the 8-byte nonce prefix followed by *n* as an unsigned 32-bit big-endian number (12 bytes);
- additional data: the 36-byte header, then *n* (u32 big-endian), then one byte that is `1` for the last chunk of
  the file and `0` for every other piece, the metadata included.

The file is cut into chunks of exactly 2^chunk-size bytes; the last one may be shorter. There is always at least one
chunk: an empty file is a single empty chunk. A reader takes chunks of
2^chunk-size + 16 bytes until the end of the file and treats the one that reaches the end as the last.

Because the number of every piece and the last-chunk flag are authenticated, a reader notices pieces that were
changed, swapped, repeated, dropped or cut off at the end. The header is authenticated by every piece, so a changed
iteration count or chunk size fails too.

## Metadata

The metadata is UTF-8 JSON:

```json
{ "name": "contract.pdf", "type": "application/pdf", "lastModified": 1700000000000, "size": 123456 }
```

`lastModified` is milliseconds since 1970. Readers strip path separators and leading dots from `name` before using it,
and check that the decrypted length equals `size`.

## What it protects, and what not

- Without the password nobody can read the contents or the original name. The size of the file is not hidden.
- PBKDF2 slows down guessing, but a short or common password can still be guessed. Use the generator (five groups of
  five characters, about 145 bits) or a long phrase.
- A forgotten password cannot be recovered, by FileForge or anyone else.
- A new salt and nonce prefix are drawn for every file, so encrypting the same file twice gives different results.
