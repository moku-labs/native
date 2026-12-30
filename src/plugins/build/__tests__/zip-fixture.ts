import { Buffer } from "node:buffer";

/**
 * Builds a ZIP archive of empty files, as small as the format allows: a local header per file,
 * the central directory, the end record.
 */
export const zipOf = (names: readonly string[], comment = ""): Buffer => {
  const locals: Buffer[] = [];
  const entries: Buffer[] = [];
  let offset = 0;
  for (const name of names) {
    const nameBytes = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04_03_4b_50, 0);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes);

    // A 4-byte extra field and a 2-byte entry comment, which a reader has to step over.
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02_01_4b_50, 0);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt16LE(4, 30);
    entry.writeUInt16LE(2, 32);
    entry.writeUInt32LE(offset, 42);
    entries.push(entry, nameBytes, Buffer.from([0, 0, 0, 0]), Buffer.from("ok"));
    offset += local.length + nameBytes.length;
  }

  const directory = Buffer.concat(entries);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06_05_4b_50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...locals, directory, end, Buffer.from(comment)]);
};
