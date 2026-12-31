#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build tiny but structurally valid .doc / .ppt OLE2 fixtures.

The A side now extracts text from legacy binary Office files itself (see
preview.js). These fixtures let test_source_isolation.js exercise that parser
against the real container layout instead of a mock:

  * sample.doc : WordDocument + 1Table, a one-piece Clx piece table
  * sample.ppt : PowerPoint Document stream with a TextCharsAtom

Run:  python make_legacy_fixtures.py
"""
import os
import struct

BASE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "test-office")
SECTOR = 512
FREESECT = 0xFFFFFFFF
ENDOFCHAIN = 0xFFFFFFFE
FATSECT = 0xFFFFFFFD

try:
    BASE.encode("gbk")
    _ENC = "gbk"
except Exception:
    _ENC = "utf-8"


def pad(data, size):
    return data + b"\x00" * (size - len(data))


def build_cfb(streams, root_name="Root Entry"):
    """streams: list of (name, bytes). Every stream is forced to >= 4096 bytes
    of logical size so the parser uses the regular FAT (not the mini-FAT)."""
    items = []
    for name, data in streams:
        logical = max(len(data), 4096)
        data = pad(data, logical)
        items.append((name, data, logical))

    # Sector allocation: one contiguous run per stream, then the directory,
    # then one FAT sector.
    starts = []
    sectors = []
    next_sector = 0
    for name, data, logical in items:
        count = (len(data) + SECTOR - 1) // SECTOR
        starts.append(next_sector)
        sectors.append(count)
        next_sector += count
    dir_start = next_sector
    next_sector += 1
    fat_start = next_sector
    next_sector += 1

    fat = [FREESECT] * (SECTOR // 4)
    for start, count in zip(starts, sectors):
        for i in range(count):
            fat[start + i] = start + i + 1 if i < count - 1 else ENDOFCHAIN
    fat[dir_start] = ENDOFCHAIN
    fat[fat_start] = FATSECT

    header = bytearray(512)
    header[0:8] = bytes([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1])
    struct.pack_into("<H", header, 24, 0x003E)       # minor
    struct.pack_into("<H", header, 26, 0x0003)       # major (512-byte sectors)
    struct.pack_into("<H", header, 28, 0xFFFE)       # byte order
    struct.pack_into("<H", header, 30, 9)            # sector shift => 512
    struct.pack_into("<H", header, 32, 6)            # mini sector shift => 64
    struct.pack_into("<I", header, 44, 1)            # number of FAT sectors
    struct.pack_into("<I", header, 48, dir_start)    # first directory sector
    struct.pack_into("<I", header, 56, 4096)         # mini stream cutoff
    struct.pack_into("<I", header, 60, ENDOFCHAIN)   # first mini FAT sector
    struct.pack_into("<I", header, 64, 0)            # mini FAT count
    struct.pack_into("<I", header, 68, ENDOFCHAIN)   # first DIFAT sector
    struct.pack_into("<I", header, 72, 0)            # DIFAT count
    for i in range(109):
        struct.pack_into("<I", header, 76 + i * 4,
                         fat_start if i == 0 else FREESECT)

    # Directory
    directory = bytearray(SECTOR)

    def entry(index, name, etype, start, size, child=0xFFFFFFFF):
        off = index * 128
        raw = name.encode("utf-16-le") + b"\x00\x00"
        directory[off:off + len(raw)] = raw
        struct.pack_into("<H", directory, off + 64, len(raw))
        directory[off + 66] = etype
        directory[off + 67] = 1  # black
        struct.pack_into("<I", directory, off + 68, 0xFFFFFFFF)
        struct.pack_into("<I", directory, off + 72, 0xFFFFFFFF)
        struct.pack_into("<I", directory, off + 76, child)
        struct.pack_into("<I", directory, off + 116, start)
        struct.pack_into("<I", directory, off + 120, size & 0xFFFFFFFF)

    # Root: child points at stream 1; streams are one linked sibling chain.
    entry(0, root_name, 5, ENDOFCHAIN, 0, child=1 if items else 0xFFFFFFFF)
    for i, (name, data, logical) in enumerate(items):
        sibling = i + 2 if i + 1 < len(items) else 0xFFFFFFFF
        entry(i + 1, name, 2, starts[i], logical)

    body = bytearray()
    for name, data, logical in items:
        body += data
    body += bytes(directory)
    body += struct.pack("<128I", *fat)
    return bytes(header) + bytes(body)


def make_doc(path):
    text = "Hello DOC 旧版文档\rSecond paragraph 第二段\r"
    wd = bytearray(4096)
    # Piece table at the end of the 1Table stream, referenced from the FIB.
    encoded = text.encode("utf-16-le")
    text_off = 0x800
    wd[text_off:text_off + len(encoded)] = encoded
    # Word 97 FIB: fcClx / lcbClx.
    table = bytearray(128)
    table[0] = 0x02                          # Pcdt marker
    struct.pack_into("<I", table, 1, 16)     # lcb = 4*(n+1) + 8*n, n=1
    struct.pack_into("<I", table, 5, 0)      # CP[0]
    struct.pack_into("<I", table, 9, len(text))  # CP[1]
    struct.pack_into("<H", table, 13, 0)     # PCD flags
    struct.pack_into("<I", table, 15, text_off)  # FC (uncompressed UTF-16)
    struct.pack_into("<H", table, 19, 0)     # prm
    struct.pack_into("<I", wd, 0x01A2, 0)    # fcClx in 1Table
    struct.pack_into("<I", wd, 0x01A6, 21)   # lcbClx
    cfb = build_cfb([("WordDocument", bytes(wd)), ("1Table", bytes(table))])
    with open(path, "wb") as f:
        f.write(cfb)


def make_ppt(path):
    text = "Slide One Title 第一页".encode("utf-16-le")
    record = struct.pack("<HHI", 0, 0x0FA0, len(text)) + text
    # Wrap in a container record too, to exercise the recursive walk.
    container = struct.pack("<HHI", 0x000F, 0x03E8, len(record)) + record
    stream = container + b"\x00" * (4096 - len(container))
    cfb = build_cfb([("PowerPoint Document", stream)])
    with open(path, "wb") as f:
        f.write(cfb)


if __name__ == "__main__":
    os.makedirs(BASE, exist_ok=True)
    make_doc(os.path.join(BASE, "sample.doc"))
    make_ppt(os.path.join(BASE, "sample.ppt"))
    print("wrote sample.doc / sample.ppt to", BASE)
