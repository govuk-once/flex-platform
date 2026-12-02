// A zip with no file times, owner or reordering, so the same code always gives the same bytes. The
// platform keeps a bundle under its SHA-256.

import { crc32, deflateRawSync } from "node:zlib";

export interface ZipFile {
  /** The file's path in the zip, with `/` between its parts. */
  readonly name: string;
  readonly content: Buffer;
}

const LOCAL_HEADER = 0x04034b50;

const CENTRAL_HEADER = 0x02014b50;

const END_OF_DIRECTORY = 0x06054b50;

// The format's version 2.0, which is what deflate needs.
const VERSION = 20;

// Made on Unix, so the file's permissions below are read.
const MADE_BY_UNIX = (3 << 8) | VERSION;

// Names are UTF-8.
const FLAGS = 0x0800;

const DEFLATE = 8;

// Midnight on 1 January 1980, the earliest time a zip can hold.
const TIME = 0;

const DATE = (1 << 5) | 1;

// Readable by anyone: Lambda runs the code as another user than the one that unpacked it.
const PERMISSIONS = 0o100644;

// Without zip64, sizes and offsets are 32 bits and counts 16.
const MAX_BYTES = 0xffffffff;

const MAX_FILES = 0xffff;

interface Header {
  readonly name: Buffer;
  readonly data: Buffer;
  readonly checksum: number;
  readonly size: number;
}

function localHeader({ name, data, checksum, size }: Header): Buffer {
  const header = Buffer.alloc(30);

  header.writeUInt32LE(LOCAL_HEADER, 0);
  header.writeUInt16LE(VERSION, 4);
  header.writeUInt16LE(FLAGS, 6);
  header.writeUInt16LE(DEFLATE, 8);
  header.writeUInt16LE(TIME, 10);
  header.writeUInt16LE(DATE, 12);
  header.writeUInt32LE(checksum, 14);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(size, 22);
  header.writeUInt16LE(name.length, 26);

  return header;
}

function centralHeader(
  { name, data, checksum, size }: Header,
  offset: number,
): Buffer {
  const header = Buffer.alloc(46);

  header.writeUInt32LE(CENTRAL_HEADER, 0);
  header.writeUInt16LE(MADE_BY_UNIX, 4);
  header.writeUInt16LE(VERSION, 6);
  header.writeUInt16LE(FLAGS, 8);
  header.writeUInt16LE(DEFLATE, 10);
  header.writeUInt16LE(TIME, 12);
  header.writeUInt16LE(DATE, 14);
  header.writeUInt32LE(checksum, 16);
  header.writeUInt32LE(data.length, 20);
  header.writeUInt32LE(size, 24);
  header.writeUInt16LE(name.length, 28);
  // The permissions are the high half of the file's external attributes.
  header.writeUInt32LE((PERMISSIONS << 16) >>> 0, 38);
  header.writeUInt32LE(offset, 42);

  return header;
}

function endOfDirectory(
  count: number,
  directoryLength: number,
  offset: number,
): Buffer {
  const end = Buffer.alloc(22);

  end.writeUInt32LE(END_OF_DIRECTORY, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directoryLength, 12);
  end.writeUInt32LE(offset, 16);

  return end;
}

export function zipOf(files: readonly ZipFile[]): Buffer {
  if (files.length > MAX_FILES) throw new Error("Too many files for a zip");

  const entries: Buffer[] = [];

  const directory: Buffer[] = [];

  let offset = 0;

  for (const { name: path, content } of files) {
    const header: Header = {
      name: Buffer.from(path, "utf8"),
      data: deflateRawSync(content, { level: 9 }),
      checksum: crc32(content),
      size: content.length,
    };

    const local = localHeader(header);

    entries.push(local, header.name, header.data);
    directory.push(centralHeader(header, offset), header.name);

    offset += local.length + header.name.length + header.data.length;
  }

  const directoryBytes = Buffer.concat(directory);

  if (offset + directoryBytes.length > MAX_BYTES) {
    throw new Error("Too large for a zip without zip64");
  }

  return Buffer.concat([
    ...entries,
    directoryBytes,
    endOfDirectory(files.length, directoryBytes.length, offset),
  ]);
}
