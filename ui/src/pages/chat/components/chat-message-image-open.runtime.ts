import { fetchControlUiResource } from "../../../app/browser-http.ts";
import type { ImageLightboxItem } from "../../../components/image-lightbox.types.ts";
import { isInlineImageSource } from "../../../lib/chat/message-extract.ts";
import { resolveSafeExternalUrl } from "../../../lib/open-external-url.ts";
import { imageTitle } from "./chat-image-presentation.ts";
import { chatImageRenditionWidth } from "./chat-image-rendition.ts";
import {
  isManagedOutgoingMediaSource,
  loadAssistantAttachmentAvailability,
} from "./chat-message-attachment-availability.ts";
import {
  resolveManagedImageResource,
  readCachedManagedImageUrl,
  loadManagedImageBlob,
  managedImageInlineVariant,
} from "./chat-message-image-loading.ts";
import {
  buildAssistantAttachmentUrl,
  isCanonicalInboundMediaSource,
} from "./chat-message-local-media.ts";
import {
  isChatMediaResourceCurrent,
  retainManagedImageBlobUrl,
  type ImageBlock,
  type ImageRenderOptions,
} from "./chat-message-media.ts";

export async function loadGalleryImage(
  image: ImageBlock,
  opts: ImageRenderOptions | undefined,
  retryFailed: boolean,
  original = false,
  thumbnail = false,
): Promise<ImageLightboxItem | null> {
  let src: string | null;
  let release: (() => void) | undefined;
  if (image.url === undefined || isManagedOutgoingMediaSource(image.url)) {
    const hasOriginal = () => readCachedManagedImageUrl(image.url, opts, image.artifactId, "full");
    let resource = resolveManagedImageResource(
      image.url,
      opts,
      image.artifactId,
      thumbnail
        ? "thumbnail"
        : original || hasOriginal()
          ? "full"
          : managedImageInlineVariant(image),
      retryFailed,
      thumbnail ? 480 : "viewer",
    );
    src = resource.value ?? (await resource.pending) ?? null;
    if (!isChatMediaResourceCurrent(resource)) {
      return null;
    }
    if (!thumbnail && hasOriginal()) {
      resource = resolveManagedImageResource(image.url, opts, image.artifactId, "full");
      src = resource.value ?? null;
    }
    if (!src) {
      return null;
    }
    release = retainManagedImageBlobUrl(resource.cacheKey);
  } else {
    if (thumbnail && !isCanonicalInboundMediaSource(image.url) && !isInlineImageSource(image.url)) {
      return null;
    }
    const availability = await loadAssistantAttachmentAvailability(image.url, opts, retryFailed);
    if (availability?.status !== "available") {
      return null;
    }
    src = buildAssistantAttachmentUrl(
      image.url,
      opts?.resourceBasePath,
      availability.mediaTicket,
      opts,
      image.fileName,
      original ? undefined : "thumbnail",
      thumbnail ? 480 : chatImageRenditionWidth("viewer"),
    );
  }
  const safeSrc = resolveSafeExternalUrl(src, window.location.href, { allowDataImage: true });
  if (!safeSrc) {
    release?.();
    return null;
  }
  return {
    src: safeSrc,
    title: imageTitle(image),
    width: image.width,
    height: image.height,
    release,
    readOriginalBlob: () => readImageOriginalBlob(image, opts),
  };
}

export async function readImageOriginalBlob(
  image: ImageBlock,
  opts?: ImageRenderOptions,
): Promise<Blob> {
  if (image.url === undefined || isManagedOutgoingMediaSource(image.url)) {
    return await loadManagedImageBlob(image.url, opts, image.artifactId);
  }
  const original = await loadGalleryImage(image, opts, true, true);
  if (!original) {
    throw new Error("Image download is unavailable");
  }
  const response = await fetchControlUiResource(original.src, {
    credentials: "same-origin",
    referrerPolicy: "no-referrer",
  });
  if (!response.ok) {
    throw new Error("Image download failed");
  }
  return await response.blob();
}
