import { useState } from "react";
import { isManualSearchTemplate } from "../../../../../shared/local-network-target";
import { useTranslation } from "../../../i18n";
import { Button } from "../../../components/ui/Button";

export function ManualSearchTemplateField({ initialTemplate = "", onSave }: { initialTemplate?: string; onSave(template: string): boolean }) {
  const { t } = useTranslation();
  const [value, setValue] = useState(initialTemplate);
  const [failure, setFailure] = useState<"invalidTemplate" | "saveFailed" | null>(null);
  return <form onSubmit={event => {
    event.preventDefault();
    const template = value.trim();
    if (!isManualSearchTemplate(template)) { setFailure("invalidTemplate"); return; }
    setFailure(onSave(template) ? null : "saveFailed");
  }}>
    <label className="ff-browser-settings__row">
      <span>{t("browserWorkspace.searchChoice.template")}</span>
      <input type="text" inputMode="url" spellCheck={false} autoComplete="off" data-search-engine-custom-template
        placeholder="https://search.example/search?q=%s" value={value}
        onChange={event => { setValue(event.currentTarget.value); setFailure(null); }} />
    </label>
    <p className="ff-browser-settings__hint">{t("browserWorkspace.searchChoice.templateHint")}</p>
    <Button size="sm" type="submit" data-search-engine-custom-save>{t("browserWorkspace.searchChoice.save")}</Button>
    {failure && <p role="alert">{t(failure === "invalidTemplate" ? "browserWorkspace.searchChoice.invalidTemplate" : "browserWorkspace.searchChoice.saveFailed")}</p>}
  </form>;
}
