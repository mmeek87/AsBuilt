import { z } from "zod";

/**
 * The feature map: everything the app does, in plain language, written by the
 * user's assistant from the code and confirmed (or corrected) by the user.
 * It lives at .asbuilt/features.json. Each feature can point to a check file
 * (.asbuilt/<check>.json). The Action never treats the map as evidence; it
 * only reports which features have checks and which don't, so coverage gaps
 * are visible instead of silent.
 */
export const FEATURE_MAP_FILE = "features.json";
/** Repository-wide AsBuilt choices, such as a standing test-site approval. */
export const SETTINGS_FILE = "settings.json";

export const settingsSchema = z
  .object({
    testSite: z
      .object({
        siteMarker: z.string().trim().min(6).max(200),
        approveAllTestActions: z.literal(true),
      })
      .strict()
      .optional(),
    // The status report saved with each run: the product's name and logo at
    // the top, and features left out on purpose (the report says how many).
    report: z
      .object({
        name: z.string().trim().min(1).max(80).optional(),
        logo: z.string().trim().min(1).max(200).optional(),
        exclude: z
          .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/))
          .max(300)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type Settings = z.infer<typeof settingsSchema>;

const text = (max: number) => z.string().trim().min(1).max(max);

export const featureMapSchema = z
  .object({
    app: text(80).optional(),
    features: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
            name: text(120),
            who: text(60).optional(),
            where: text(200).optional(),
            check: z
              .string()
              .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
              .optional(),
            why: text(160).optional(),
            confirmed: z.boolean().optional(),
            // Planned features (start with AsBuilt, or a later phase):
            // "now" counts toward the plan, "later" doesn't, "dropped" is
            // kept with its reason. Features without a phase behave as before.
            phase: z.enum(["now", "later", "dropped"]).optional(),
            // What the user was promised, in their words, before it was built.
            promise: text(300).optional(),
            // The assistant says it's built. Can only make results stricter.
            built: z.literal(true).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(300),
    // Pages in the code that aren't features (for example /auth/callback),
    // so the out-of-date warning doesn't keep listing them.
    notFeatures: z.array(text(200)).max(300).optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    const seen = new Set<string>();
    for (const f of m.features) {
      if (seen.has(f.id))
        ctx.addIssue({ code: "custom", message: `Duplicate feature id "${f.id}".` });
      seen.add(f.id);
    }
  });

export type FeatureMap = z.infer<typeof featureMapSchema>;

export type Coverage = {
  /** Pages in the code the map doesn't mention; added ones first. */
  unmapped?: { path: string; added?: boolean }[];
  total: number;
  checked: number;
  unchecked: { name: string; why?: string; confirmed?: boolean }[];
  unconfirmed: number;
  url?: string;
};

/**
 * A feature counts as checked only when its check file actually ran in this
 * workflow. A missing or broken check file leaves it unchecked.
 */
export function coverage(
  map: FeatureMap,
  ran: Set<string>,
  url?: string,
): Coverage {
  // Planned features are reported by the plan, not as coverage gaps.
  const unchecked = map.features
    .filter((f) => !f.phase)
    .filter((f) => !f.check || !ran.has(f.check))
    .map((f) => ({
      name: f.name,
      why: f.check && !ran.has(f.check) ? `check file ${f.check}.json didn't run` : f.why,
      confirmed: f.confirmed,
    }));
  return {
    total: map.features.filter((f) => !f.phase).length,
    checked: map.features.filter((f) => !f.phase).length - unchecked.length,
    unchecked,
    unconfirmed: map.features.filter((f) => f.confirmed === false).length,
    url,
  };
}
