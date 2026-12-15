// Turning whatever the person dropped (folders, .zip, .skill) into one archive
// per skill, ready to send. The server re-checks everything; this only packages.
import { zipSync, type Zippable } from 'fflate';

export const MAX_BYTES = 30 * 1024 * 1024;

export interface Package {
  label: string; // what the person dropped, for messages
  archive: Uint8Array;
}

interface Loose {
  path: string;
  file: File;
}

const isArchive = (name: string) => /\.(zip|skill)$/i.test(name);

function readEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

async function walk(entry: FileSystemEntry, prefix: string, out: Loose[]): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    out.push({ path: prefix + entry.name, file });
    return;
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  // readEntries returns results in batches; keep calling until it returns none.
  for (let batch = await readEntries(reader); batch.length > 0; batch = await readEntries(reader)) {
    for (const child of batch) await walk(child, `${prefix}${entry.name}/`, out);
  }
}

async function pack(label: string, files: Loose[]): Promise<Package> {
  const total = files.reduce((n, f) => n + f.file.size, 0);
  if (total > MAX_BYTES) throw new Error(`${label} is larger than 30 MB.`);
  const tree: Zippable = {};
  for (const f of files) tree[f.path] = [new Uint8Array(await f.file.arrayBuffer()), { level: 1 }];
  return { label, archive: zipSync(tree) };
}

async function fromArchiveFile(file: File): Promise<Package> {
  if (file.size > MAX_BYTES) throw new Error(`${file.name} is larger than 30 MB.`);
  return { label: file.name, archive: new Uint8Array(await file.arrayBuffer()) };
}

/** Each dropped folder or archive becomes one package. Loose files together become one. */
export async function packagesFromDrop(items: DataTransferItemList): Promise<Package[]> {
  // Entries must be captured synchronously, before any await, or the browser discards them.
  const entries: FileSystemEntry[] = [];
  for (const item of Array.from(items)) {
    const entry = item.kind === 'file' ? item.webkitGetAsEntry() : null;
    if (entry) entries.push(entry);
  }

  const packages: Package[] = [];
  const loose: Loose[] = [];
  for (const entry of entries) {
    if (entry.isDirectory) {
      const files: Loose[] = [];
      await walk(entry, '', files);
      packages.push(await pack(entry.name, files));
    } else {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      if (isArchive(file.name)) packages.push(await fromArchiveFile(file));
      else loose.push({ path: file.name, file });
    }
  }
  if (loose.length > 0) packages.push(await pack('Dropped files', loose));
  return packages;
}

/** From the file pickers: an archive, or a folder chosen with the folder picker. */
export async function packagesFromPicker(list: FileList): Promise<Package[]> {
  const files = Array.from(list);
  if (files.length === 0) return [];
  const inFolder = files.filter((f) => f.webkitRelativePath);
  if (inFolder.length > 0) {
    const label = inFolder[0]!.webkitRelativePath.split('/')[0]!;
    return [await pack(label, inFolder.map((f) => ({ path: f.webkitRelativePath, file: f })))];
  }
  return Promise.all(files.filter((f) => isArchive(f.name)).map(fromArchiveFile));
}
