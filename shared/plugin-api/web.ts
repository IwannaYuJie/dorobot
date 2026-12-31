/** Host interface revision, independent of both application and Web release versions. */
export const WEB_HOST_API = 1;

export interface WebHostApiRange {
  /** Both endpoints are inclusive. */
  min: number;
  max: number;
}

export interface WebReleaseManifest {
  /** Three-part version of the independently released Web client. */
  version: string;
  /** Version and SHA-256 of the release metadata, used as the immutable directory name. */
  webBuild: string;
  hostApi: WebHostApiRange;
  gitHead: string;
  /** Relative paths to SHA-256, including the Vite graph and excluding this manifest. */
  files: Record<string, string>;
}

export interface WebReleaseStatus extends Omit<WebReleaseManifest, "files"> {
  command: "build" | "verify" | "stage" | "activate" | "rollback";
  files: number;
  assets: number;
  dynamicEntries: number;
}
