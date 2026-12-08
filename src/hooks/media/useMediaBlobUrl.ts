import { useEffect, useState } from "react";
import { useDataLayer } from "../../data/data-layer-context";
import { resolveMediaBlob } from "./media-blob-cache";

/**
 * Resolve an `mxc://` URI to an in-memory object URL for display. Media is
 * fetched as a Blob via the data layer and turned into an object URL here, so it
 * never lands in the browser's HTTP disk cache (IL-4: nothing at rest in the
 * browser). The underlying fetch is deduped across all consumers by
 * {@link resolveMediaBlob}, so the same avatar in many list rows costs one
 * network round-trip; each consumer still creates and revokes its own object URL
 * when the mxc changes or the component unmounts. Returns undefined while
 * loading, on error, or when `mxc` is absent.
 */
export function useMediaBlobUrl(mxc: string | undefined): string | undefined {
  const dataLayer = useDataLayer();
  const [url, setUrl] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (mxc === undefined) {
      setUrl(undefined);
      return undefined;
    }
    setUrl(undefined);
    let objectUrl: string | undefined;
    let cancelled = false;
    void resolveMediaBlob(mxc, () => dataLayer.resolveMedia(mxc)).then(
      (blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      },
      () => {
        if (!cancelled) setUrl(undefined);
      },
    );
    return () => {
      cancelled = true;
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl);
    };
  }, [dataLayer, mxc]);

  return url;
}
