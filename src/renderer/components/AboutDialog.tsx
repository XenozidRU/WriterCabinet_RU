import { useEffect, useState } from 'react';
import {
  getAppInfo,
  getDbStatus,
  isElectron,
  openDataFolder,
  type AppInfo,
  type DbStatus
} from '../api';

interface AboutDialogProps {
  open: boolean;
  onClose: () => void;
}

// «О программе» (S0.5): название, версия, путь к папке данных (план, критерий приёмки).
// Открывается из меню «Справка» и из боковой панели (ТЗ 7.2: профиль — «О приложении»).
export default function AboutDialog({ open, onClose }: AboutDialogProps) {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [status, setStatus] = useState<DbStatus | null>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    void (async () => {
      const [i, s] = await Promise.all([getAppInfo(), getDbStatus()]);
      if (!alive) return;
      setInfo(i);
      setStatus(s);
    })();
    return () => {
      alive = false;
    };
  }, [open]);

  // Закрытие по Escape.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="about-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h2 id="about-title" className="modal__title">
          О программе
        </h2>
        <p className="about__name">Кабинет Кабира</p>
        <p className="about__desc">
          Локальное десктоп-приложение для написания книг с ИИ-помощью.
          Все данные хранятся только на этом компьютере.
        </p>

        <dl className="kv">
          <dt>Версия</dt>
          <dd>{info ? info.version : '…'}</dd>
          <dt>Папка данных</dt>
          <dd>
            <code>{info?.userData ?? '…'}</code>
          </dd>
          <dt>Файл базы данных</dt>
          <dd>
            <code>{status?.ok ? status.path : 'недоступна'}</code>
          </dd>
        </dl>

        <div className="row">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={openDataFolder}
            disabled={!isElectron}
          >
            Открыть папку данных
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Закрыть
          </button>
        </div>
      </div>
    </div>
  );
}