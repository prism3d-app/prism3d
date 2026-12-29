/** Workshop addresses. The private artifact API still belongs to Projects. */
export const PRINT_QUEUE = "/printers/queue";
export const PRINT_UPLOADS = `${PRINT_QUEUE}/uploads`;

export const printUploadAddress = (id: string) => `${PRINT_UPLOADS}/${encodeURIComponent(id)}`;

export function printUploadId(path: string) {
  if (!path.startsWith(`${PRINT_UPLOADS}/`)) return undefined;
  try {
    const id = decodeURIComponent(path.slice(PRINT_UPLOADS.length + 1));
    return /^[\w-]+$/.test(id) ? id.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

export function isPrintUploads(path: string) {
  return path === PRINT_UPLOADS || printUploadId(path) !== undefined;
}
