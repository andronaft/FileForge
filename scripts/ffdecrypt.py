#!/usr/bin/env python3
"""Decrypt a .ffenc file made by FileForge's "Encrypt files" tool, without FileForge or a browser.

    pip install cryptography
    python3 ffdecrypt.py secret.pdf.ffenc            # asks for the password, writes secret.pdf next to it
    python3 ffdecrypt.py secret.pdf.ffenc -o out/    # into another folder

The format is described in docs/ENCRYPTION.md. This script is the reference reader: if FileForge ever disappears,
your files still open.
"""
import argparse, getpass, json, os, pathlib, re, struct, sys, unicodedata

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from cryptography.hazmat.primitives import hashes
from cryptography.exceptions import InvalidTag

MAGIC, HEADER, TAG = b"FFENC1", 36, 16


def decrypt(src, password, out_dir):
    with open(src, "rb") as f:
        header = f.read(HEADER)
        if len(header) < HEADER or not header.startswith(MAGIC):
            sys.exit(f"{src}: not a FileForge encrypted file")
        kdf, chunk_log2 = header[6], header[7]
        (iterations,) = struct.unpack(">I", header[8:12])
        salt, prefix = header[12:28], header[28:36]
        if kdf != 1 or not 10 <= chunk_log2 <= 24 or not 100_000 <= iterations <= 10_000_000:
            sys.exit(f"{src}: unknown settings or a damaged file")
        key = PBKDF2HMAC(hashes.SHA256(), 32, salt, iterations).derive(unicodedata.normalize("NFC", password).encode())
        aes = AESGCM(key)

        def open_piece(n, data, last):
            return aes.decrypt(prefix + struct.pack(">I", n), data, header + struct.pack(">IB", n, 1 if last else 0))

        (meta_len,) = struct.unpack(">I", f.read(4))
        try:
            meta = json.loads(open_piece(0, f.read(meta_len), False))
        except InvalidTag:
            sys.exit(f"{src}: wrong password, or the file is damaged")
        name = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", str(meta.get("name") or "file")).lstrip(".") or "file"
        target = pathlib.Path(out_dir or pathlib.Path(src).parent) / name
        if target.exists():
            sys.exit(f"{target} already exists")
        step, size = (1 << chunk_log2) + TAG, os.fstat(f.fileno()).st_size
        tmp = target.with_name(target.name + ".part")
        written, n = 0, 1
        with open(tmp, "wb") as out:
            try:
                if f.tell() >= size:
                    raise InvalidTag
                while f.tell() < size:
                    piece = f.read(step)
                    plain = open_piece(n, piece, f.tell() == size)
                    out.write(plain)
                    written += len(plain)
                    n += 1
            except InvalidTag:
                out.close(); tmp.unlink()
                sys.exit(f"{src}: the file is damaged or cut off")
        if meta.get("size") not in (None, written):
            tmp.unlink(); sys.exit(f"{src}: the file is damaged or cut off")
        tmp.rename(target)
        if meta.get("lastModified"):
            t = meta["lastModified"] / 1000
            os.utime(target, (t, t))
        print(f"{src} -> {target}")


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("files", nargs="+")
    ap.add_argument("-o", "--out", help="folder for the decrypted files (default: next to each file)")
    ap.add_argument("--password-env", metavar="VAR", help="read the password from this environment variable")
    a = ap.parse_args()
    password = os.environ[a.password_env] if a.password_env else getpass.getpass("Password: ")
    for src in a.files:
        decrypt(src, password, a.out)


if __name__ == "__main__":
    main()
