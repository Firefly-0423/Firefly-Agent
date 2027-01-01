/** A connection can follow its default; explicitly choosing a model pins its stable binding. */
export type ModelChoiceIdentity = { id: string; bindingId?: string };
export const modelBindingId = (choice: ModelChoiceIdentity) => choice.bindingId ?? choice.id;
export const matchesModelChoice = (choice: ModelChoiceIdentity, id?: string) =>
  id !== undefined && (choice.id === id || choice.bindingId === id);
