import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "../../../i18n";
import { AskUserPanel, PermissionPanel, PopQuizPanel } from "./InteractionPanel";
import { resolveComposerSlot, type ComposerInteraction } from "./run-presentation";
import type { PopQuizGradedQuestion, PopQuizSubmission } from "../../../../../shared/pop-quiz";
import "./RunExperience.css";

type ComposerSlotProps = {
  onQuizSkip?: (quizId: string) => Promise<{ ok: boolean; error?: string }>;
  onQuizSubmit?: (submission: PopQuizSubmission) => Promise<{ ok: boolean; error?: string; graded?: PopQuizGradedQuestion[] }>;
  onPermissionDecision?: (interactionId: string, allowed: boolean | "reject-and-stop") => void;
  onIgnore?: (interactionId: string) => void;
  onAnswer?: (interactionId: string, answer: unknown) => void;
  interactionPending?: number;
  interactionBusy?: boolean;
  interaction?: ComposerInteraction;
  composer: ReactNode;
};

function ChevronDownIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>;
}

/**
 * The composer's place on the page. A pending approval, question or quiz takes that place: the composer fades out
 * (still mounted, so the draft and attachments stay) and the card fades in over it. The card can be folded away into a
 * one-line button above the composer; it comes back when that button is pressed, and a new card always opens expanded.
 */
export function ComposerSlot({ composer: input, interaction: card, interactionBusy: locked = false, interactionPending: waiting = 0, onAnswer: answer, onIgnore: ignore, onPermissionDecision: decide, onQuizSubmit: submitQuiz, onQuizSkip: skipQuiz }: ComposerSlotProps) {
  const { t: translate } = useTranslation();
  const placement = resolveComposerSlot(card);
  const [foldedFor, setFoldedFor] = useState<string | undefined>();
  const folded = card !== undefined && foldedFor === card.id;
  const occupied = card !== undefined && !folded;
  const rootRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const hadCard = useRef(false);

  // A card that opens takes keyboard focus on the card itself (not on a button, so a stray Enter cannot approve it);
  // Tab then reaches the choices. When the card is answered and focus has nowhere to go, it returns to the composer.
  useEffect(() => {
    if (occupied) {
      cardRef.current?.focus({ preventScroll: true });
    } else if (hadCard.current && !card && document.activeElement === document.body) {
      rootRef.current?.querySelector<HTMLTextAreaElement>(".ff-composer-slot__composer textarea")?.focus({ preventScroll: true });
    }
    hadCard.current = card !== undefined;
  }, [occupied, card?.id, card === undefined]); // eslint-disable-line react-hooks/exhaustive-deps

  const fold = () => {
    if (!card) return;
    setFoldedFor(card.id);
  };
  // Folding from the card would drop focus with it; the button that reopens the card takes it.
  useEffect(() => {
    if (folded) rootRef.current?.querySelector<HTMLButtonElement>(".ff-composer-slot__restore")?.focus({ preventScroll: true });
  }, [folded]);
  const unfold = () => setFoldedFor(undefined);
  const onCardKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); fold(); }
  };

  const panel = card?.kind === "ask"
    ? <AskUserPanel interaction={card} disabled={locked} onAnswer={(value) => answer?.(card.id, value)} onIgnore={() => ignore?.(card.id)} />
    : card?.kind === "permission"
      ? <PermissionPanel interaction={card} disabled={locked} onDecision={(allowed) => decide?.(card.id, allowed)} />
      : card?.kind === "quiz"
        ? <PopQuizPanel interaction={card} disabled={locked} onSubmit={submitQuiz} onSkip={skipQuiz} />
        : null;

  return <div ref={rootRef} className={`ff-composer-slot is-${placement}${occupied ? " is-occupied" : ""}${folded ? " is-folded" : ""}`}>
    {card && folded && <button type="button" className="ff-composer-slot__restore" aria-expanded={false} onClick={unfold}>
      <span className="ff-composer-slot__restore-dot" aria-hidden="true" />{translate("interaction.expandPending")}
    </button>}
    {card && occupied && waiting > 0 && <span className="ff-composer-slot__pending" role="status">
      {translate("interaction.pendingMore", { count: waiting })}
    </span>}
    {panel && <div ref={cardRef} className="ff-composer-slot__interaction" hidden={folded} tabIndex={-1} onKeyDown={onCardKeyDown}>
      {panel}
      <button type="button" className="ff-composer-slot__fold" aria-label={translate("interaction.collapse")} title={translate("interaction.collapse")} onClick={fold}>
        <ChevronDownIcon />
      </button>
    </div>}
    <div className="ff-composer-slot__composer" inert={occupied ? true : undefined}>{input}</div>
  </div>;
}
