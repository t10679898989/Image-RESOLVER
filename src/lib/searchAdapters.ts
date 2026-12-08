export type AdapterCapabilityMode = "automatic_api" | "browser_automation" | "manual_open_tabs" | "unsupported";

export interface AdapterCapability {
  mode: AdapterCapabilityMode;
  limitation?: string;
}

export interface PublicImagePayload {
  imageId: string;
  originalFilename: string;
  sha256: string;
  phash: string;
  dhash: string;
  width: number;
  height: number;
  fileSize: number;
  publicUrl: string;
  searchImageDataUrl?: string;
  expiresAt: string;
}

export interface CandidateImage {
  candidateUrl: string; // The URL to view the specific result
  sourcePageUrl: string; // Same as above, or the gallery page
  thumbnailUrl?: string; // Direct image URL of the candidate
  width?: number;
  height?: number;
  resolutionText?: string;
  fileSizeBytes?: number;
  similarity?: number;
  title?: string;
  rawScore?: number;
  trustedMatch?: boolean;
}

export interface AdapterSearchResult {
  engine:
    | "tineye"
    | "ascii2d"
    | "konachan"
    | "yandere"
    | "saucenao"
    | "iqdb"
    | "zerochan"
    | "anime-pictures"
    | "manual";
  capability: AdapterCapability;
  status: "completed_with_candidates" | "manual_required" | "failed" | "unsupported" | "service_down" | "blocked";
  searchPageUrl?: string; // The URL to open the search engine manually
  candidates: CandidateImage[];
}

export abstract class SearchAdapter {
  abstract readonly engineName: AdapterSearchResult["engine"];
  abstract readonly capability: AdapterCapability;
  abstract search(payload: PublicImagePayload): Promise<AdapterSearchResult>;
}

async function postBackendSearchAdapter(options: {
  engine: AdapterSearchResult["engine"];
  endpoint: string;
  searchPageUrl: string;
  capability: AdapterCapability;
  publicUrl: string;
  searchImageDataUrl?: string;
}): Promise<AdapterSearchResult> {
  const { engine, endpoint, searchPageUrl, capability, publicUrl, searchImageDataUrl } = options;
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tempUrl: publicUrl, searchImageDataUrl })
    });
    if (res.ok) {
      const data = await res.json();
      if (data.success && data.results && data.results.length > 0) {
        return {
          engine,
          capability,
          status: "completed_with_candidates",
          searchPageUrl,
          candidates: data.results.map((r: any) => ({
            candidateUrl: r.candidateUrl,
            sourcePageUrl: r.sourcePageUrl,
            thumbnailUrl: r.thumbnailUrl,
            similarity: typeof r.similarity === "number" ? r.similarity / 100 : undefined,
            title: r.title,
            width: r.width,
            height: r.height,
            resolutionText: r.resolutionText,
            fileSizeBytes: r.fileSizeBytes,
            trustedMatch: Boolean(r.trustedMatch)
          }))
        };
      } else if (data.error === "service_down") {
        return { engine, capability, status: "service_down", searchPageUrl, candidates: [] };
      } else if (data.error === "rate_limit" || data.error === "cloudflare_block") {
        return { engine, capability, status: "blocked", searchPageUrl, candidates: [] };
      } else if (data.success) {
        return { engine, capability, status: "completed_with_candidates", searchPageUrl, candidates: [] };
      }
    }
  } catch (e) {
    console.error(`${engine} auto search failed`, e);
  }
  return {
    engine,
    capability,
    status: "manual_required",
    searchPageUrl,
    candidates: []
  };
}

export class TinEyeAdapter extends SearchAdapter {
  readonly engineName = "tineye";
  readonly capability: AdapterCapability = {
    mode: "automatic_api",
    limitation: "Automated direct reverse matching with dimensions & file size.",
  };
  search(payload: PublicImagePayload): Promise<AdapterSearchResult> {
    return postBackendSearchAdapter({
      engine: this.engineName,
      endpoint: "/api/search-tineye",
      searchPageUrl: `https://tineye.com/search?url=${encodeURIComponent(payload.publicUrl)}`,
      capability: this.capability,
      publicUrl: payload.publicUrl,
      searchImageDataUrl: payload.searchImageDataUrl
    });
  }
}

export class Ascii2dAdapter extends SearchAdapter {
  readonly engineName = "ascii2d";
  readonly capability: AdapterCapability = {
    mode: "automatic_api",
    limitation: "Automated search crawler returning dimensions & file size.",
  };
  search(payload: PublicImagePayload): Promise<AdapterSearchResult> {
    return postBackendSearchAdapter({
      engine: this.engineName,
      endpoint: "/api/search-ascii2d",
      searchPageUrl: `https://ascii2d.net/search/url/${encodeURIComponent(payload.publicUrl)}`,
      capability: this.capability,
      publicUrl: payload.publicUrl
    });
  }
}

export class KonachanAdapter extends SearchAdapter {
  readonly engineName = "konachan";
  readonly capability: AdapterCapability = {
    mode: "automatic_api",
    limitation: "Automated Moebooru reverse search returning dimensions, exact file size & similarity.",
  };
  search(payload: PublicImagePayload): Promise<AdapterSearchResult> {
    return postBackendSearchAdapter({
      engine: this.engineName,
      endpoint: "/api/search-konachan",
      searchPageUrl: `https://konachan.com/post/similar?url=${encodeURIComponent(payload.publicUrl)}`,
      capability: this.capability,
      publicUrl: payload.publicUrl,
      searchImageDataUrl: payload.searchImageDataUrl
    });
  }
}

export class YandereAdapter extends SearchAdapter {
  readonly engineName = "yandere";
  readonly capability: AdapterCapability = {
    mode: "automatic_api",
    limitation: "Automated Moebooru reverse search returning dimensions, exact file size & similarity.",
  };
  search(payload: PublicImagePayload): Promise<AdapterSearchResult> {
    return postBackendSearchAdapter({
      engine: this.engineName,
      endpoint: "/api/search-yandere",
      searchPageUrl: `https://yande.re/post/similar?url=${encodeURIComponent(payload.publicUrl)}`,
      capability: this.capability,
      publicUrl: payload.publicUrl,
      searchImageDataUrl: payload.searchImageDataUrl
    });
  }
}

export class SauceNAOAdapter extends SearchAdapter {
  readonly engineName = "saucenao";
  readonly capability: AdapterCapability = {
    mode: "automatic_api",
    limitation: "Automated similarity & dimension matching via SauceNAO.",
  };
  search(payload: PublicImagePayload): Promise<AdapterSearchResult> {
    return postBackendSearchAdapter({
      engine: this.engineName,
      endpoint: "/api/search-saucenao",
      searchPageUrl: `https://saucenao.com/search.php?url=${encodeURIComponent(payload.publicUrl)}`,
      capability: this.capability,
      publicUrl: payload.publicUrl
    });
  }
}

export class IQDBAdapter extends SearchAdapter {
  readonly engineName = "iqdb";
  readonly capability: AdapterCapability = {
    mode: "automatic_api",
    limitation: "Automated multi-booru similarity & dimension matching via IQDB.",
  };
  search(payload: PublicImagePayload): Promise<AdapterSearchResult> {
    return postBackendSearchAdapter({
      engine: this.engineName,
      endpoint: "/api/search-iqdb",
      searchPageUrl: `https://iqdb.org/?url=${encodeURIComponent(payload.publicUrl)}`,
      capability: this.capability,
      publicUrl: payload.publicUrl,
      searchImageDataUrl: payload.searchImageDataUrl
    });
  }
}

export class ZerochanAdapter extends SearchAdapter {
  readonly engineName = "zerochan";
  readonly capability: AdapterCapability = {
    mode: "automatic_api",
    limitation: "Automated Zerochan similarity & dimension matching via IQDB.",
  };
  search(payload: PublicImagePayload): Promise<AdapterSearchResult> {
    return postBackendSearchAdapter({
      engine: this.engineName,
      endpoint: "/api/search-zerochan",
      searchPageUrl: `https://zerochan.iqdb.org/?url=${encodeURIComponent(payload.publicUrl)}`,
      capability: this.capability,
      publicUrl: payload.publicUrl,
      searchImageDataUrl: payload.searchImageDataUrl
    });
  }
}

export class AnimePicturesAdapter extends SearchAdapter {
  readonly engineName = "anime-pictures";
  readonly capability: AdapterCapability = {
    mode: "automatic_api",
    limitation: "Automated Anime-Pictures similarity & dimension matching via IQDB.",
  };
  search(payload: PublicImagePayload): Promise<AdapterSearchResult> {
    return postBackendSearchAdapter({
      engine: this.engineName,
      endpoint: "/api/search-animepictures",
      searchPageUrl: `https://anime-pictures.iqdb.org/?url=${encodeURIComponent(payload.publicUrl)}`,
      capability: this.capability,
      publicUrl: payload.publicUrl,
      searchImageDataUrl: payload.searchImageDataUrl
    });
  }
}

export const ALL_ADAPTERS: SearchAdapter[] = [
  // Group 1: Parse both file size and dimensions
  new TinEyeAdapter(),
  new Ascii2dAdapter(),
  new KonachanAdapter(),
  new YandereAdapter(),
  // Group 2: Parse similarity and dimensions
  new SauceNAOAdapter(),
  new IQDBAdapter(),
  new ZerochanAdapter(),
  new AnimePicturesAdapter()
];
