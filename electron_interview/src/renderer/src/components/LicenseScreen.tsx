import { useState } from "react";
import type { LicenseStatus } from "../../../shared/licenseStatus";

interface LicenseScreenProps {
  license: LicenseStatus;
  /** Missing when the app is locked. */
  onClose?: () => void;
  onActivated: () => void;
}

export function LicenseScreen({ license, onClose, onActivated }: LicenseScreenProps): JSX.Element {
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setBusy(true);
    const message = await window.api.invoke("license:activate", key).catch((err) => String(err));
    setBusy(false);
    setError(message as string | null);
    if (!message) onActivated();
  };

  const handleCopy = (): void => {
    navigator.clipboard
      .writeText(license.pcCode)
      .then(() => setCopied(true))
      .catch(() => setError("The code could not be copied. Select it and press Ctrl+C."));
  };

  if (license.state === "unknown") {
    return (
      <div role="alert" className="flex-1 min-h-0 rounded-2xl bg-white/5 border border-white/15 p-4 text-sm text-gray-200">
        This PC could not be identified, so the app cannot start. Close it and start it again. If this keeps happening, an
        antivirus program may be blocking Windows PowerShell.
      </div>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="flex-1 min-h-0 overflow-y-auto rounded-2xl bg-white/5 backdrop-blur-md border border-white/15 p-4 text-xs text-gray-200"
    >
      <h2 className="text-lg font-bold text-emerald-400 mb-2">
        {onClose ? "Enter your key" : "Your trial has ended"}
      </h2>
      <p className="mb-4">
        {onClose ? "To keep using Interview Assistant after the trial" : "To keep using Interview Assistant"}, send this PC
        code to the person who gave you the app. You get a key that works on this PC only.
      </p>
      <p className="font-medium">Your PC code</p>
      <div className="flex items-center gap-2 mt-1 mb-4">
        <code className="text-base text-gray-100 bg-white/10 border border-white/20 rounded-lg px-3 py-1.5 select-text">
          {license.pcCode}
        </code>
        <button
          type="button"
          onClick={handleCopy}
          className="px-4 py-1.5 bg-white/10 hover:bg-white/20 rounded-lg transition-colors border border-white/15"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <label className="block mb-3">
        <span className="font-medium">Key</span>
        <textarea
          rows={3}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          className="w-full mt-1 bg-white/10 border border-white/20 rounded-lg p-2 text-xs text-gray-100 focus:outline-none focus:border-emerald-500"
        />
      </label>
      {error && (
        <p role="alert" className="text-red-300 mb-3">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <button
          type="submit"
          disabled={busy || !key.trim()}
          className="px-4 py-1.5 font-medium bg-emerald-600/30 hover:bg-emerald-500/50 disabled:bg-white/5 disabled:text-gray-500 rounded-lg transition-colors"
        >
          Unlock
        </button>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 bg-white/10 hover:bg-white/20 rounded-lg transition-colors border border-white/15"
          >
            Close
          </button>
        )}
      </div>
    </form>
  );
}
