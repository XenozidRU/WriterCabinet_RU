import { useState } from 'react';
import type { ReactNode } from 'react';
import Dialog from '../Dialog';

// Общие диалоги WP3: формы создания/редактирования и подтверждение удаления.
// Используются вкладкой «Структура» и экраном «Редактор».

export interface FormField {
  name: string;
  label: string;
  kind: 'text' | 'textarea' | 'select';
  placeholder?: string;
  value: string;
  options?: { value: string; label: string }[]; // kind='select'
  hint?: string;
}

interface FormDialogProps {
  title: string;
  fields: FormField[];
  submitLabel: string;
  onSubmit: (values: Record<string, string>) => Promise<void>;
  onClose: () => void;
}

// Диалог с произвольными полями. Пустые обязательные поля и ошибки
// сервера показываются под формой; после успеха вызывается onClose.
export function FormDialog({ title, fields, submitLabel, onSubmit, onClose }: FormDialogProps) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((f) => [f.name, f.value]))
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = (name: string, value: string) => setValues((v) => ({ ...v, [name]: value }));

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSubmit(values);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <Dialog title={title} onClose={onClose}>
      <div className="dialog-form">
        {fields.map((f) => (
          <label className="field" key={f.name}>
            <span className="field__label">{f.label}</span>
            {f.kind === 'textarea' ? (
              <textarea
                className="input dialog-form__textarea"
                rows={4}
                placeholder={f.placeholder}
                value={values[f.name] ?? ''}
                disabled={busy}
                onChange={(e) => set(f.name, e.target.value)}
              />
            ) : f.kind === 'select' ? (
              <select
                className="input"
                value={values[f.name] ?? ''}
                disabled={busy}
                onChange={(e) => set(f.name, e.target.value)}
              >
                {(f.options ?? []).map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            ) : (
              <input
                className="input"
                type="text"
                placeholder={f.placeholder}
                value={values[f.name] ?? ''}
                disabled={busy}
                onChange={(e) => set(f.name, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void submit();
                  }
                }}
              />
            )}
            {f.hint && <span className="field__hint">{f.hint}</span>}
          </label>
        ))}
        {error && <p className="status-err">{error}</p>}
        <div className="row row--end">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            Отмена
          </button>
          <button type="button" className="btn" onClick={() => void submit()} disabled={busy}>
            {busy ? 'Подождите…' : submitLabel}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

interface ConfirmDialogProps {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

// Подтверждение опасного действия (удаление, откат версии).
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  danger,
  onConfirm,
  onClose
}: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <Dialog title={title} onClose={busy ? () => undefined : onClose}>
      <div className="dialog-form">
        <div className="dialog-form__message">{message}</div>
        {error && <p className="status-err">{error}</p>}
        <div className="row row--end">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            Отмена
          </button>
          <button
            type="button"
            className={danger ? 'btn btn--danger' : 'btn'}
            onClick={() => void confirm()}
            disabled={busy}
          >
            {busy ? 'Подождите…' : confirmLabel}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

// Ошибка IPC → короткий человеческий текст.
export function dialogError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}