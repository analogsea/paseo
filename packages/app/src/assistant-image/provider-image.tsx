import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, Image, Text } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ProviderImageReference } from "@getpaseo/protocol/provider-images";
import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import { persistAttachmentFromBytes } from "@/attachments/service";
import type { AttachmentMetadata } from "@/attachments/types";
import { useAttachmentPreviewUrl } from "@/attachments/use-attachment-preview-url";
import { useAttachmentLightbox } from "@/components/attachment-lightbox-context";
import { PressHighlight } from "@/components/ui/press-highlight";
import { MarkdownBlockStack } from "@/components/markdown/block-stack";
import { useHostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { parseRasterImageDimensions } from "./raster-dimensions";

const MAX_PREVIEW_HEIGHT = 560;
const styles = StyleSheet.create((theme) => ({
  preview: { width: "100%", alignSelf: "flex-start", borderRadius: 8, overflow: "hidden" },
  image: { width: "100%", height: "100%" },
  unavailable: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.content },
  loading: { alignSelf: "flex-start" },
}));

interface ProviderImagePreviewProps {
  client: Pick<DaemonClient, "readAgentImage"> | null;
  session: object | null;
  agentId: string;
  image: ProviderImageReference;
}

interface AcquiredImage {
  attachment: AttachmentMetadata;
  width: number;
  height: number;
}

function ProviderImagePreview({ client, session, agentId, image }: ProviderImagePreviewProps) {
  const { t } = useTranslation();
  const { open, localLightbox } = useAttachmentLightbox();
  const label = image.altText?.trim() || t("panels.file.filePanels.builtin.image");
  const { id, size, mimeType: expectedMime } = image;
  const request = useMemo(
    () => ({ client, session, agentId, id, size, expectedMime }),
    [client, session, agentId, id, size, expectedMime],
  );
  const [result, setResult] = useState<{
    request: typeof request;
    image: AcquiredImage | null;
  } | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  useEffect(() => {
    const reader = request.client;
    if (!reader) return;
    let disposed = false;
    let release: (() => void) | undefined;
    void (async () => {
      try {
        const { bytes, mimeType } = await reader.readAgentImage(request.agentId, request.id);
        if (disposed) return;
        const dimensions = parseRasterImageDimensions(bytes);
        if (!dimensions || bytes.byteLength !== request.size || mimeType !== request.expectedMime) {
          setResult({ request, image: null });
          return;
        }
        const attachment = await persistAttachmentFromBytes({ bytes, mimeType });
        if (disposed) return;
        release = retainAttachmentForGarbageCollection(attachment.id);
        setResult({ request, image: { attachment, ...dimensions } });
      } catch {
        if (!disposed) setResult({ request, image: null });
      }
    })();
    return () => {
      disposed = true;
      release?.();
    };
  }, [request]);

  // Validate every mount against the daemon. The preview store only holds bytes
  // already delivered to this mount and never authorizes a subsequent read.
  const current = result?.request === request ? result : null;
  const acquired = current?.image;
  const preview = useAttachmentPreviewUrl(acquired?.attachment);
  const uri = preview.status === "ready" ? preview.url : null;
  const source = useMemo(() => (uri ? { uri } : null), [uri]);
  const openImage = useCallback(() => {
    if (acquired) open({ type: "attachment", metadata: acquired.attachment });
  }, [acquired, open]);
  const handleError = useCallback(() => setFailedUrl(uri), [uri]);
  if (
    !client ||
    current?.image === null ||
    preview.status === "failed" ||
    (preview.status === "ready" && preview.url === failedUrl)
  ) {
    return <Text style={styles.unavailable}>{t("message.attachments.imageUnavailable")}</Text>;
  }
  if (!acquired || !source) {
    return <ActivityIndicator accessibilityLabel={label} style={styles.loading} />;
  }
  const aspectRatio = acquired.width / acquired.height;
  return (
    <>
      <PressHighlight
        accessibilityRole="button"
        accessibilityLabel={label}
        style={[
          styles.preview,
          { aspectRatio, maxWidth: Math.min(acquired.width, MAX_PREVIEW_HEIGHT * aspectRatio) },
        ]}
        onPress={openImage}
      >
        <Image
          accessible={false}
          source={source}
          style={styles.image}
          resizeMode="contain"
          onError={handleError}
        />
      </PressHighlight>
      {localLightbox}
    </>
  );
}

export function ProviderImages({
  serverId = "",
  agentId = "",
  images,
  children,
}: {
  serverId?: string;
  agentId?: string;
  images: ProviderImageReference[];
  children: ReactNode;
}) {
  const status = useHostRuntimeConnectionStatus(serverId);
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const session = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  const reader =
    agentId && status === "online" && session?.features?.agentImageRead ? client : null;
  return (
    <MarkdownBlockStack>
      {children}
      {images.map((image) => (
        <ProviderImagePreview
          key={image.id}
          client={reader}
          session={session}
          agentId={agentId}
          image={image}
        />
      ))}
    </MarkdownBlockStack>
  );
}
