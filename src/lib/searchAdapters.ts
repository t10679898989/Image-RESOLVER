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
  candidateUrl: string; // The URL to view the specific result (e.g. Pixiv / Booru post)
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
    | "pixiv"
    | "danbooru"
    | "iqdb"
    | "gelbooru"
    | "sankaku"
    | "e-shuushuu"
    | "zerochan"
    | "anime-pictures"
    | "google"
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

export class PixivAdapter extends SearchAdapter {
  readonly engineName = "pixiv";
  readonly capability: AdapterCapability = {
    mode: "automatic_api",
    limitation: "Automated Pixiv artwork matching via SauceNAO Pixiv DB (db=5).",
  };
  search(payload: PublicImagePayload): Promise<AdapterSearchResult> {
    return postBackendSearchAdapter({
      engine: this.engineName,
      endpoint: "/api/search-pixiv",
      searchPageUrl: `https://saucenao.com/search.php?db=5&url=${encodeURIComponent(payload.publicUrl)}`,
      capability: this.capability,
      publicUrl: payload.publicUrl
    });
  }
}

export class DanbooruAdapter extends SearchAdapter {
  readonly engineName = "danbooru";
  readonly capability: AdapterCapability = {
    mode: "automatic_api",
    limitation: "Automated similarity & dimension matching via Danbooru IQDB.",
  };
  search(payload: PublicImagePayload): Promise<AdapterSearchResult> {
    return postBackendSearchAdapter({
      engine: this.engineName,
      endpoint: "/api/search-danbooru",
      searchPageUrl: `https://danbooru.donmai.us/iqdb_queries?url=${encodeURIComponent(payload.publicUrl)}`,
      capability: this.capability,
      publicUrl: payload.publicUrl,
      searchImageDataUrl: payload.searchImageDataUrl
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

export class GelbooruAdapter extends SearchAdapter {
  readonly engineName = "gelbooru";
  readonly capability: AdapterCapability = {
    mode: "automatic_api",
    limitation: "Automated Gelbooru similarity & dimension matching via IQDB.",
  };
  search(payload: PublicImagePayload): Promise<AdapterSearchResult> {
    return postBackendSearchAdapter({
      engine: this.engineName,
      endpoint: "/api/search-gelbooru",
      searchPageUrl: `https://gelbooru.iqdb.org/?url=${encodeURIComponent(payload.publicUrl)}`,
      capability: this.capability,
      publicUrl: payload.publicUrl,
      searchImageDataUrl: payload.searchImageDataUrl
    });
  }
}

export class SankakuAdapter extends SearchAdapter {
  readonly engineName = "sankaku";
  readonly capability: AdapterCapability = {
    mode: "automatic_api",
    limitation: "Automated Sankaku Channel similarity & dimension matching via IQDB.",
  };
  search(payload: PublicImagePayload): Promise<AdapterSearchResult> {
    return postBackendSearchAdapter({
      engine: this.engineName,
      endpoint: "/api/search-sankaku",
      searchPageUrl: `https://sankaku.iqdb.org/?url=${encodeURIComponent(payload.publicUrl)}`,
      capability: this.capability,
      publicUrl: payload.publicUrl,
      searchImageDataUrl: payload.searchImageDataUrl
    });
  }
}

export class EShuushuuAdapter extends SearchAdapter {
  readonly engineName = "e-shuushuu";
  readonly capability: AdapterCapability = {
    mode: "automatic_api",
    limitation: "Automated e-shuushuu similarity & dimension matching via IQDB.",
  };
  search(payload: PublicImagePayload): Promise<AdapterSearchResult> {
    return postBackendSearchAdapter({
      engine: this.engineName,
      endpoint: "/api/search-eshuushuu",
      searchPageUrl: `https://e-shuushuu.iqdb.org/?url=${encodeURIComponent(payload.publicUrl)}`,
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

export class GoogleLensAdapter extends SearchAdapter {
  readonly engineName = "google";
  readonly capability: AdapterCapability = {
    mode: "manual_open_tabs",
    limitation: "API requires complex browser automation or paid GCP Vision API. Currently limited to manual tabs.",
  };
  async search(payload: PublicImagePayload): Promise<AdapterSearchResult> {
    const url = `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(payload.publicUrl)}`;
    return {
      engine: this.engineName,
      capability: this.capability,
      status: "manual_required",
      searchPageUrl: url,
      candidates: []
    };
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
  new PixivAdapter(),
  new DanbooruAdapter(),
  new IQDBAdapter(),
  new GelbooruAdapter(),
  new SankakuAdapter(),
  new EShuushuuAdapter(),
  new ZerochanAdapter(),
  new AnimePicturesAdapter(),
  // Group 3: Manual tab fallback
  new GoogleLensAdapter()
];
