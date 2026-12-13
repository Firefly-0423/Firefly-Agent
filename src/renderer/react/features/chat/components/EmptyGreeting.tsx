import { useEffect, useState } from "react";
import { useTranslation } from "../../../i18n";
import "./EmptyGreeting.css";

export type DayPeriod = "morning" | "afternoon" | "evening";

/** 5:00–11:59 is morning, 12:00–17:59 afternoon, and everything from 18:00 to 4:59 is evening. */
export function dayPeriod(date: Date): DayPeriod {
  const hour = date.getHours();
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 18) return "afternoon";
  return "evening";
}

const SUGGESTION_KEYS = ["a", "b", "c"] as const;

type EmptyGreetingProps = {
  mode: string;
  /** Called with the suggestion text; the caller puts it in the composer. It is never sent from here. */
  onPick: (text: string) => void;
};

/** The empty page's title (by time of day), a one-line hint, and a few suggestions that fill the composer when clicked. */
export function EmptyGreeting({ mode, onPick }: EmptyGreetingProps) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => new Date());
  // The page can stay open across noon or evening; look at the clock again every minute.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const suggestionMode = mode === "work" || mode === "code" ? mode : "chat";
  return (
    <div className="ff-workspace-greeting">
      <h2 className="ff-workspace-greeting__title">{t(`chatPage.greeting.${dayPeriod(now)}.${mode === "chat" ? "chat" : "task"}`)}</h2>
      <p className="ff-workspace-greeting__hint">{t(`chatPage.emptyHint.${mode}`)}</p>
      <ul className="ff-empty-suggestions" aria-label={t("chatPage.suggestionsLabel")}>
        {SUGGESTION_KEYS.map((key) => {
          const text = t(`chatPage.suggestions.${suggestionMode}.${key}`);
          return (
            <li key={key}>
              <button type="button" className="ff-empty-suggestions__item" onClick={() => onPick(text)}>{text}</button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
