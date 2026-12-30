/*
 * Phone photos are far larger than a request may be, so a picture is made
 * smaller here before it is sent. PNG stays PNG to keep its transparency, and
 * WEBP becomes PNG because the PDF invoices cannot draw WEBP.
 */
const PNG_LIMIT = 1.5 * 1024 * 1024;

const draw = (bitmap: ImageBitmap, width: number, height: number, type: string) =>
  new Promise<Blob>((resolve, reject) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    // JPEG has no transparency: without a background those parts turn black.
    if (type === 'image/jpeg') {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, width, height);
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not read this picture'))), type, 0.85);
  });

export async function shrinkImage(file: File, maxSide: number): Promise<File> {
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error('Could not read this picture');
  });
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  let type = file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
  let blob = await draw(bitmap, width, height, type);
  if (type === 'image/png' && blob.size > PNG_LIMIT) {
    type = 'image/jpeg';
    blob = await draw(bitmap, width, height, type);
  }
  bitmap.close();
  return new File([blob], type === 'image/jpeg' ? 'picture.jpg' : 'picture.png', { type });
}
