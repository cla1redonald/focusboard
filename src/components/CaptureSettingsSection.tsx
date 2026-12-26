import type { Settings } from "../app/types";
import { CAPTURE_SOURCES, SOURCE_CONFIG, type CaptureSource } from "../app/captureTypes";
import {
  CAPTURE_MODES,
  MODE_LABELS,
  RETENTION_CHOICES,
  modeFor,
  normalizeCaptureSettings,
  type CaptureMode,
  type CaptureSettings,
} from "../app/captureRules";

type Props = {
  settings: Settings;
  onChange: (settings: Settings) => void;
  /** False when the database has not had the capture migration, so nothing can expire yet. */
  expiryAvailable?: boolean | null;
};

// What sends captures under each source name.
const SOURCE_HINTS: Record<CaptureSource, string> = {
  email: "Forwarded email",
  slack: "The message shortcut",
  shortcut: "Shortcuts and the add-card webhook",
  browser: "Pages clipped from the browser",
  whatsapp: "Forwarded messages",
  in_app: "The CLI, MCP and API tokens",
};

const select =
  "rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-1.5 text-sm text-gray-900 dark:text-white outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20";

function retentionLabel(days: number): string {
  return days === 0 ? "Keep until I decide" : `${days} days`;
}

/**
 * The capture part of Settings. Three things only: what each source does, who
 * is ignored, and how long an unreviewed item is kept.
 */
export function CaptureSettingsSection({ settings, onChange, expiryAvailable }: Props) {
  const capture = normalizeCaptureSettings(settings.capture);
  const update = (patch: Partial<CaptureSettings>) => onChange({ ...settings, capture: { ...capture, ...patch } });
  const retentionChoices = RETENTION_CHOICES.includes(capture.retentionDays)
    ? RETENTION_CHOICES
    : [...RETENTION_CHOICES, capture.retentionDays];

  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-700/50 p-4">
      <div className="mb-1 text-sm font-semibold text-gray-900 dark:text-white">Capture</div>
      <div className="mb-3 text-xs text-gray-500 dark:text-gray-400">
        Nothing sent in from outside becomes a card unless you add it, or you set its source to Add when clear.
      </div>

      <div className="space-y-4">
        <div>
          <div className="mb-1 text-sm font-medium text-gray-900 dark:text-white">What each source does</div>
          <div className="mb-2 text-xs text-gray-500 dark:text-gray-400">
            Off: not shown. Review: waits in the inbox. Digest: one inbox entry a day, not read by AI. Add when clear: a
            suggestion the AI is sure about becomes a card, the rest wait.
          </div>
          <div className="space-y-2">
            {CAPTURE_SOURCES.map((source) => (
              <div key={source} className="flex items-center justify-between gap-3">
                <label htmlFor={`capture-mode-${source}`} className="min-w-0">
                  <div className="text-sm text-gray-900 dark:text-white">
                    <span aria-hidden="true" className="mr-1.5">
                      {SOURCE_CONFIG[source].icon}
                    </span>
                    {SOURCE_CONFIG[source].label}
                  </div>
                  <div className="text-xs text-gray-500 dark:text-gray-400">{SOURCE_HINTS[source]}</div>
                </label>
                <select
                  id={`capture-mode-${source}`}
                  value={modeFor(capture, source)}
                  onChange={(e) => update({ modes: { ...capture.modes, [source]: e.target.value as CaptureMode } })}
                  className={select}
                >
                  {CAPTURE_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {MODE_LABELS[mode]}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>
          <div className="mt-2 text-xs text-gray-500 dark:text-gray-400">
            Anything that arrives with an API token is never added for you: Add when clear acts as Review there. Today
            that is the CLI, MCP and the capture relay, which email, the Share Sheet shortcut, browser clips and
            WhatsApp forwards all come through. So for now Add when clear only adds cards from the Slack message
            shortcut when you use it yourself, and from the add-card webhook.
            A request sent straight to the capture address with the webhook secret, or from this app while you are
            signed in, can also add cards. Nothing built into FocusBoard sends one that way today.
          </div>
        </div>

        <div>
          <div className="mb-1 text-sm font-medium text-gray-900 dark:text-white">Ignore list</div>
          {capture.ignore.length === 0 ? (
            <div className="text-xs text-gray-500 dark:text-gray-400">
              Nobody is ignored. Use &ldquo;Ignore things like this&rdquo; on an inbox item to add its sender or channel.
            </div>
          ) : (
            <ul className="space-y-1">
              {capture.ignore.map((rule) => (
                <li
                  key={rule.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-1.5"
                >
                  <span className="min-w-0 truncate text-sm text-gray-900 dark:text-white">
                    {SOURCE_CONFIG[rule.source].label} {rule.kind === "channel" ? "channel" : "from"}{" "}
                    <span className="font-medium">{rule.value}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => update({ ignore: capture.ignore.filter((r) => r.id !== rule.id) })}
                    aria-label={`Stop ignoring ${rule.value}`}
                    className="shrink-0 rounded-lg border border-gray-200 dark:border-gray-600 px-2.5 py-1 text-xs text-gray-600 dark:text-gray-300 transition hover:bg-gray-50 dark:hover:bg-gray-600"
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex items-center justify-between gap-3">
          <label htmlFor="capture-retention" className="min-w-0">
            <div className="text-sm font-medium text-gray-900 dark:text-white">Keep unreviewed items for</div>
            <div className="text-xs text-gray-500 dark:text-gray-400">
              Counted from when an item was first shown to you, not from when it arrived. Expired items can be restored
              from the inbox. Choosing a shorter period expires anything already past it.
            </div>
            {expiryAvailable === false && (
              <div className="mt-1 text-xs text-amber-700 dark:text-amber-400">
                Not active yet: the database is waiting for the capture update. Nothing will expire until it is applied.
              </div>
            )}
          </label>
          <select
            id="capture-retention"
            value={capture.retentionDays}
            onChange={(e) => update({ retentionDays: Number(e.target.value) })}
            className={select}
          >
            {retentionChoices.map((days) => (
              <option key={days} value={days}>
                {retentionLabel(days)}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}
