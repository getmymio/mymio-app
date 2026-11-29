const stillTypes=['image/png', 'image/jpeg', 'image/webp'];
export const avatarImageTypes=stillTypes.join(',');
export const avatarGifType='image/gif';
const assetTypes=[...stillTypes,avatarGifType];
export const avatarAssetTypes=assetTypes.join(',');

/** Decode user-selected raster files locally and keep overlay payloads small. */
export async function prepareAvatarAsset(file: File): Promise<string> {
  if (!assetTypes.includes(file.type)) throw new Error('Choose a PNG, JPEG, WebP or GIF image.');
  if (file.type === 'image/gif' && file.size > 1_048_576) throw new Error('Choose a GIF smaller than 1 MB to keep its animation.');
  if (file.size > 20_000_000) throw new Error('Choose images smaller than 20 MB. Mymio will resize them for your overlay.');
  const source = await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(new Error('This image could not be read.')); reader.readAsDataURL(file); });
  const image = new Image();
  await new Promise<void>((resolve, reject) => { image.onload = () => resolve(); image.onerror = () => reject(new Error('This file could not be decoded as an image.')); image.src = source; });
  if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth * image.naturalHeight > 60_000_000) throw new Error('Choose an image up to 60 megapixels.');
  if (file.type === 'image/gif') {
    if (Math.max(image.naturalWidth, image.naturalHeight) > 1024) throw new Error('Choose a GIF up to 1024 × 1024 pixels.');
    return source;
  }
  if (file.size <= 250_000 && Math.max(image.naturalWidth, image.naturalHeight) <= 512) return source;
  const canvas = document.createElement('canvas'), context = canvas.getContext('2d');
  if (!context) throw new Error('Image resizing is unavailable in this browser. Try a smaller image.');
  for (const edge of [512, 384, 256, 128]) {
    const scale = Math.min(1, edge / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    context.clearRect(0, 0, canvas.width, canvas.height); context.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [.86, .68, .5]) {
      const result = canvas.toDataURL('image/webp', quality);
      if (result.length <= 650_000) return result;
    }
  }
  throw new Error('This image is still too large after resizing. Choose a simpler image.');
}
