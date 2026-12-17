/** The download budget shared by daemon and clients. */
export const MAX_PROVIDER_IMAGE_DOWNLOAD_BYTES = 20 * 1024 * 1024;

/** Compatibility text for a protected image when its typed reference cannot be rendered. */
export const PROVIDER_IMAGE_PLACEHOLDER =
  "\n\nImage output. Update Paseo to view this attachment.\n\n";

export interface ProviderImageReference {
  id: string;
  mimeType: string;
  size: number;
  altText?: string;
}
