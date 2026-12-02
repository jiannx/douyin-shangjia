import { realpath } from 'node:fs/promises';
import path from 'node:path';

export async function resolveCaptureImage(captureDir: string, file: string, jobId?: string): Promise<string | undefined> {
  try {
    const [root, filename] = await Promise.all([realpath(captureDir), realpath(file)]);
    const allowed = jobId ? path.join(root, jobId) : root;
    if (filename.startsWith(allowed + path.sep) && /\.(?:png|jpe?g|webp)$/i.test(filename)) return filename;
  } catch {
    // The capture may have been removed from local storage.
  }
}
