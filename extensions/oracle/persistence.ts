import { open } from "node:fs/promises";
import { hasErrorCode } from "./config.ts";

export async function writeNewSyncedFile(path: string, text: string): Promise<void> {
  await using file = await open(path, "wx", 0o600);
  await file.writeFile(text);
  await file.sync();
}

export async function syncFile(path: string): Promise<void> {
  // FlushFileBuffers on Windows requires a writable file handle.
  await using file = await open(path, "r+");
  await file.sync();
}

export async function syncDirectory(path: string): Promise<void> {
  try {
    await using directory = await open(path, "r");
    await directory.sync();
  } catch (error) {
    if (
      !["EPERM", "EINVAL", "EISDIR", "EBADF", "ENOTSUP"].some((code) => hasErrorCode(error, code))
    ) {
      throw error;
    }
  }
}
