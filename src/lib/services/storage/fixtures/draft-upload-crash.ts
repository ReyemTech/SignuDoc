import { createDraftEnvelope } from "../../../envelopes.ts";
import { withPendingUploadSources } from "../../pending-uploads.ts";
import { createLocalStorageService } from "../local.ts";

process.once(
  "message",
  async ({
    userId,
    key,
    rootDir,
  }: {
    userId: string;
    key: string;
    rootDir: string;
  }) => {
    const storage = createLocalStorageService({ rootDir });
    const paused = {
      ...storage,
      claimObject: async (marker: string, generation?: string) => {
        const acquired = await storage.claimObject!(marker, generation);
        if (!acquired)
          throw new Error("The fixture could not acquire the upload.");
        process.send!(generation);
        return new Promise<boolean>(() => {});
      },
    };
    await withPendingUploadSources(
      userId,
      [{ key, filename: "source.pdf" }],
      paused,
      (sources) =>
        createDraftEnvelope(
          userId,
          { documents: sources, title: "Interrupted draft" },
          { storageService: paused },
        ),
    );
  },
);
