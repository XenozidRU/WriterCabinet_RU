import { useCallback, useEffect, useRef, useState } from 'react';
import * as api from '../api';
import type {
  BookView,
  VoiceView,
  VoicegenChapterSummary,
  VoicegenDoneEvent,
  VoicegenProgressEvent,
  VoicegenSegmentView,
  VoicegenSegmentsResult,
  VoicegenState,
  VoicegenTrashEntry
} from '../api';
import Dialog from '../components/Dialog';
import { ConfirmDialog, dialogError } from '../components/structure/StructureDialogs';
import VoicesPanel from '../components/characters/VoicesPanel';

// Экран «Аудио» (WP18/WP19, план фазы 3 §3; ТЗ 5.3): озвучка глав (генерация WAV по
// сегментам с кэшем), монтаж главы в мастер (сведение музыки — WP19), прослушивание,
// экспорт MP3/WAV, голоса книги, корзина сегментов, музыкальные дорожки книги.
// Вкладки: Озвучка / Голоса / Музыка.
// Прогресс генерации — события voicegen:progress|done|error (фильтр по bookId).

interface AudioScreenProps {
  /** Активная книга из «Текста» (может быть null). */
  initialBookId: number | null;
  /** Перейти на экран «Модели» (выбор модели озвучки). */
  onOpenModels: () => void;
}

type TabId = 'voice' | 'voices' | 'music';

const TABS: { id: TabId; label: string }[] = [
  { id: 'voice', label: 'Озвучка' },
  { id: 'voices', label: 'Голоса' },
  { id: 'music', label: 'Музыка' }
];

const STATE_LABELS: Record<VoicegenSegmentView['state'], string> = {
  ready: 'Готово',
  stale: 'Устарел',
  empty: 'Не озвучен',
  failed: 'Ошибка'
};

function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function fmtWhen(iso: string): string {
  try {
    return new Date(iso).toLocaleString('ru-RU');
  } catch {
    return iso;
  }
}

function segmentPreview(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > 120 ? `${t.slice(0, 120)}…` : t;
}

// --- прослушивание ассетов (audio:read / music:read → Blob → <audio>) ------------

/** Чтение байтов файла для воспроизведения + MIME-тип. */
type AssetReader = (id: number) => Promise<{ data: Uint8Array; mime: string }>;

const readAudioAssetBytes: AssetReader = async (id) => {
  const res = await api.readAudioAsset(id);
  return { data: res.data, mime: res.format === 'mp3' ? 'audio/mpeg' : 'audio/wav' };
};

const readMusicTrackBytes: AssetReader = async (id) => {
  const res = await api.readMusicTrack(id);
  return { data: res.data, mime: 'audio/wav' };
};

function useAssetPlayer(read: AssetReader = readAudioAssetBytes) {
  const [playingId, setPlayingId] = useState<number | null>(null);
  const audioEl = useRef<HTMLAudioElement | null>(null);
  const objectUrl = useRef<string | null>(null);

  const stop = useCallback(() => {
    if (audioEl.current) {
      audioEl.current.pause();
      audioEl.current = null;
    }
    if (objectUrl.current) {
      URL.revokeObjectURL(objectUrl.current);
      objectUrl.current = null;
    }
    setPlayingId(null);
  }, []);

  const play = useCallback(
    async (assetId: number) => {
      if (playingId === assetId) {
        stop();
        return;
      }
      stop();
      const res = await read(assetId);
      const url = URL.createObjectURL(new Blob([res.data.slice()], { type: res.mime }));
      objectUrl.current = url;
      const el = new Audio(url);
      audioEl.current = el;
      el.onended = () => stop();
      setPlayingId(assetId);
      await el.play();
    },
    [playingId, stop, read]
  );

  useEffect(() => stop, [stop]);
  return { playingId, play, stop };
}

// --- вкладка «Музыка» (WP19, отложенный бэклог фазы 3, решение О8) ---------------

function MusicTab({ bookId, chapters }: { bookId: number | null; chapters: VoicegenChapterSummary[] }) {
  const [tracks, setTracks] = useState<api.MusicTrackView[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [bindChapterId, setBindChapterId] = useState<number | ''>('');
  const [deleteAsk, setDeleteAsk] = useState<api.MusicTrackView | null>(null);
  const player = useAssetPlayer(readMusicTrackBytes);

  const reload = useCallback(async () => {
    if (bookId == null) {
      setTracks([]);
      return;
    }
    try {
      const list = await api.listMusicTracks({ bookId });
      setTracks(list);
      setErr(null);
    } catch (e) {
      setErr(dialogError(e));
    }
  }, [bookId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Загрузка WAV: диалог выбора → копирование в assets книги (привязка — как
  // выбрано в селекторе; «Для всей книги» — chapter_id NULL).
  const loadTrack = async () => {
    if (bookId == null) return;
    setBusy(true);
    setErr(null);
    try {
      const filePath = await api.musicPick();
      if (!filePath) return; // пользователь отменил
      await api.musicCreate({
        bookId,
        filePath,
        chapterId: bindChapterId === '' ? null : Number(bindChapterId)
      });
      await reload();
    } catch (e) {
      setErr(dialogError(e));
    } finally {
      setBusy(false);
    }
  };

  const patchTrack = async (id: number, patch: { name?: string; chapterId?: number | null; volume?: number }) => {
    try {
      await api.updateMusicTrack(id, patch);
      await reload();
      setErr(null);
    } catch (e) {
      setErr(dialogError(e));
    }
  };

  const chapterTitle = (id: number): string => chapters.find((c) => c.id === id)?.title ?? `Глава ${id}`;

  if (bookId == null) {
    return (
      <div className="card">
        <h2>Музыка</h2>
        <p className="placeholder-note">Выберите книгу, чтобы управлять музыкальными дорожками.</p>
      </div>
    );
  }

  return (
    <div className="card">
      <h2>Музыка</h2>
      <p className="placeholder-note">
        Фоновые WAV-дорожки сводятся в мастер главы при «Монтаже» (вкладка «Озвучка» → редактор главы). Короткие
        дорожки зацикливаются на длину мастера, длинные — обрезаются. Поддерживаются только WAV-файлы (MP3 — вне
        объёма). Дорожки «Для всей книги» звучат в мастерах всех глав книги.
      </p>
      {err && <p className="status-err">{err}</p>}
      <div className="row">
        <select
          className="input"
          value={bindChapterId}
          onChange={(e) => setBindChapterId(e.target.value === '' ? '' : Number(e.target.value))}
          aria-label="Привязка новой дорожки"
        >
          <option value="">Для всей книги</option>
          {chapters.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
        <button type="button" className="btn" disabled={busy} onClick={() => void loadTrack()}>
          {busy ? 'Загрузка…' : 'Загрузить дорожку'}
        </button>
      </div>
      {tracks === null ? (
        <p className="placeholder-note">Загрузка…</p>
      ) : tracks.length === 0 ? (
        <p className="placeholder-note">Дорожек пока нет — загрузите WAV-файл выше.</p>
      ) : (
        <ul className="list">
          {tracks.map((t) => (
            <li key={t.id} className="list__item">
              <div className="row">
                <input
                  className="input"
                  style={{ flex: 1 }}
                  defaultValue={t.name}
                  aria-label="Имя дорожки"
                  onBlur={(e) => {
                    const name = e.target.value.trim();
                    if (name && name !== t.name) void patchTrack(t.id, { name });
                  }}
                />
                <span className="badge badge--small">{fmtDuration(t.duration_ms)}</span>
                <button
                  type="button"
                  className="btn btn--small"
                  onClick={() => void player.play(t.id).catch((e) => setErr(dialogError(e)))}
                >
                  {player.playingId === t.id ? '⏸ Стоп' : '▶ Слушать'}
                </button>
              </div>
              <div className="row">
                <select
                  className="input"
                  value={t.chapter_id ?? ''}
                  aria-label="Привязка дорожки"
                  onChange={(e) =>
                    void patchTrack(t.id, { chapterId: e.target.value === '' ? null : Number(e.target.value) })
                  }
                >
                  <option value="">Для всей книги</option>
                  {chapters.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.title}
                    </option>
                  ))}
                </select>
                <label className="row" style={{ gap: 4 }}>
                  Громкость, %
                  <input
                    className="input"
                    type="number"
                    min={0}
                    max={200}
                    step={5}
                    style={{ width: 90 }}
                    defaultValue={Math.round(t.volume * 100)}
                    aria-label="Громкость дорожки"
                    onBlur={(e) => {
                      const pct = Number(e.target.value);
                      const next = Math.max(0, Math.min(200, Math.round(pct || 0)));
                      if (next !== Math.round(t.volume * 100)) void patchTrack(t.id, { volume: next / 100 });
                    }}
                  />
                </label>
                <span className="placeholder-note">{t.chapter_id == null ? 'вся книга' : chapterTitle(t.chapter_id)}</span>
                <button type="button" className="btn btn--small btn--danger" onClick={() => setDeleteAsk(t)}>
                  Удалить
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {deleteAsk && (
        <ConfirmDialog
          title="Удалить дорожку?"
          message={`Дорожка «${deleteAsk.name}» и её файл будут удалены с диска без возможности восстановления.`}
          confirmLabel="Удалить"
          danger
          onConfirm={async () => {
            try {
              await api.deleteMusicTrack(deleteAsk.id);
              player.stop();
              await reload();
            } catch (e) {
              setErr(dialogError(e));
            }
            setDeleteAsk(null);
          }}
          onClose={() => setDeleteAsk(null)}
        />
      )}
    </div>
  );
}

// --- диалог редактирования сегмента --------------------------------------------

function SegmentEditDialog({
  segment,
  voices,
  narratorVoiceId,
  onClose,
  onSaved
}: {
  segment: VoicegenSegmentView;
  voices: VoiceView[];
  narratorVoiceId: number | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [text, setText] = useState(segment.text);
  const [voiceId, setVoiceId] = useState<string>(segment.voice_id != null ? String(segment.voice_id) : '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.updateAudioSegment(segment.id, {
        text,
        voiceId: voiceId === '' ? null : Number(voiceId)
      });
      onSaved();
      onClose();
    } catch (e) {
      setErr(dialogError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title={`Сегмент ${segment.sort_order + 1}`} onClose={busy ? () => undefined : onClose} wide>
      <div className="dialog-form">
        <label className="field">
          <span>Текст сегмента</span>
          <textarea className="input" rows={6} value={text} maxLength={100000} onChange={(e) => setText(e.target.value)} />
        </label>
        <label className="field">
          <span>Голос</span>
          <select className="input" value={voiceId} onChange={(e) => setVoiceId(e.target.value)}>
            {segment.kind === 'narration' ? (
              <option value="">Голос повествования книги{ narratorVoiceId != null ? ' (по умолчанию)' : ' — не задан'}</option>
            ) : (
              <option value="">— Не назначен —</option>
            )}
            {voices.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
                {v.book_id === null ? ' (глобальный)' : ''}
              </option>
            ))}
          </select>
        </label>
        {err && <p className="status-err">{err}</p>}
        <p className="placeholder-note">
          После изменения текста или голоса сегмент потребуется перегенерировать — файл станет «устаревшим».
        </p>
        <div className="row row--end">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            Отмена
          </button>
          <button type="button" className="btn" onClick={() => void save()} disabled={busy || !text.trim()}>
            {busy ? 'Сохранение…' : 'Сохранить'}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

// --- диалог корзины ---------------------------------------------------------------

function TrashDialog({
  bookId,
  chapters,
  onClose,
  onChanged
}: {
  bookId: number;
  chapters: VoicegenChapterSummary[];
  onClose: () => void;
  onChanged: () => void;
}) {
  const [entries, setEntries] = useState<VoicegenTrashEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [clearAsk, setClearAsk] = useState(false);

  const reload = useCallback(async () => {
    try {
      setEntries(await api.voicegenTrashList(bookId));
      setErr(null);
    } catch (e) {
      setErr(dialogError(e));
    }
  }, [bookId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const chapterTitle = (id: number): string => chapters.find((c) => c.id === id)?.title ?? `Глава ${id}`;

  return (
    <Dialog title="Корзина сегментов" onClose={onClose} wide>
      {err && <p className="status-err">{err}</p>}
      {entries === null ? (
        <p className="placeholder-note">Загрузка…</p>
      ) : entries.length === 0 ? (
        <p className="placeholder-note">Корзина пуста.</p>
      ) : (
        <ul className="list">
          {entries.map((e) => (
            <li key={e.segmentId} className="list__item">
              <div className="row">
                <strong>{chapterTitle(e.chapterId)}</strong>
                <span className="badge badge--small">№ {e.row.sort_order + 1}</span>
                <span className="placeholder-note">удалён {fmtWhen(e.deletedAt)}</span>
              </div>
              <div className="placeholder-note">{segmentPreview(e.row.text)}</div>
              <div className="row row--end">
                <button
                  type="button"
                  className="btn btn--small"
                  onClick={async () => {
                    try {
                      await api.voicegenTrashRestore(bookId, e.segmentId);
                      await reload();
                      onChanged();
                    } catch (e2) {
                      setErr(dialogError(e2));
                    }
                  }}
                >
                  Восстановить
                </button>
                <button
                  type="button"
                  className="btn btn--small btn--danger"
                  onClick={async () => {
                    try {
                      await api.voicegenTrashRemove(bookId, e.segmentId);
                      await reload();
                      onChanged();
                    } catch (e2) {
                      setErr(dialogError(e2));
                    }
                  }}
                >
                  Удалить навсегда
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {entries && entries.length > 0 && (
        <div className="row row--end">
          <button type="button" className="btn btn--danger" onClick={() => setClearAsk(true)}>
            Очистить корзину
          </button>
        </div>
      )}
      {clearAsk && (
        <ConfirmDialog
          title="Очистить корзину?"
          message="Все файлы удалённых сегментов будут удалены с диска без возможности восстановления."
          confirmLabel="Очистить"
          danger
          onConfirm={async () => {
            const res = await api.voicegenTrashClear(bookId);
            await reload();
            onChanged();
            void res;
          }}
          onClose={() => setClearAsk(false)}
        />
      )}
    </Dialog>
  );
}

// --- диалог редактора главы (сегменты + монтаж + экспорт) --------------------------

function ChapterEditorDialog({
  bookId,
  book,
  chapter,
  voices,
  reloadToken,
  onClose,
  onChanged
}: {
  bookId: number;
  book: BookView;
  chapter: VoicegenChapterSummary;
  voices: VoiceView[];
  reloadToken: number;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [data, setData] = useState<VoicegenSegmentsResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busySegment, setBusySegment] = useState<number | null>(null);
  const [editing, setEditing] = useState<VoicegenSegmentView | null>(null);
  const [trashAsk, setTrashAsk] = useState<VoicegenSegmentView | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [sampleText, setSampleText] = useState('Это пробный отрывок для проверки голоса.');
  const [sampleBusy, setSampleBusy] = useState(false);
  const [montageBusy, setMontageBusy] = useState(false);
  const [exportBusy, setExportBusy] = useState<'wav' | 'mp3' | null>(null);
  const [pauseMs, setPauseMs] = useState<string>('');
  const [normalize, setNormalize] = useState(false);
  const [bitrate, setBitrate] = useState<string>('');

  const player = useAssetPlayer();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    try {
      const res = await api.voicegenSegments(bookId, chapter.id);
      if (!mounted.current) return;
      setData(res);
      setPauseMs(String(res.montage.pauseMs));
      setNormalize(res.montage.normalize);
      setBitrate(String(res.montage.bitrateKbps));
      setErr(null);
    } catch (e) {
      if (mounted.current) setErr(dialogError(e));
    }
  }, [bookId, chapter.id]);

  useEffect(() => {
    void reload();
  }, [reload, reloadToken]);

  const regenerate = async (seg: VoicegenSegmentView) => {
    setBusySegment(seg.id);
    setErr(null);
    try {
      const res = await api.voicegenRegenerateSegment(seg.id);
      if (!res.ok) setErr(res.error ?? 'Не удалось перегенерировать сегмент');
      await reload();
      onChanged();
    } catch (e) {
      setErr(dialogError(e));
    } finally {
      if (mounted.current) setBusySegment(null);
    }
  };

  const playSample = async () => {
    const voiceName = data?.narratorVoiceName ?? voices[0]?.name ?? null;
    if (!voiceName) {
      setErr('Нет голоса для пробы — назначьте голос повествования или голос книги на вкладке «Голоса»');
      return;
    }
    setSampleBusy(true);
    setErr(null);
    try {
      const res = await api.synthesizeTtsSample({ voice: voiceName, input: sampleText, format: 'wav' });
      const url = URL.createObjectURL(new Blob([res.data.slice()], { type: 'audio/wav' }));
      const el = new Audio(url);
      el.onended = () => URL.revokeObjectURL(url);
      await el.play();
      setNotice(`Проба: ${res.voice} · ${res.model}`);
    } catch (e) {
      setErr(dialogError(e));
    } finally {
      if (mounted.current) setSampleBusy(false);
    }
  };

  const runMontage = async () => {
    setMontageBusy(true);
    setErr(null);
    try {
      const res = await api.voicegenMontage(bookId, chapter.id, {
        pauseMs: Number(pauseMs) || 0,
        normalize,
        bitrateKbps: Number(bitrate) || undefined
      });
      setNotice(
        `Мастер собран: ${res.fragments} фрагмент(ов), длительность ${fmtDuration(res.durationMs)}` +
          (res.missing.length ? `; пропущено сегментов: ${res.missing.length}` : '') +
          (res.music
            ? `; музыка: сведено дорожек: ${res.music.tracks.length}` +
              (res.music.errors.length
                ? `; ошибок: ${res.music.errors.map((x) => `${x.name} (${x.reason})`).join('; ')}`
                : '')
            : '')
      );
      await reload();
      onChanged();
    } catch (e) {
      setErr(dialogError(e));
    } finally {
      if (mounted.current) setMontageBusy(false);
    }
  };

  const runExport = async (format: 'wav' | 'mp3') => {
    setExportBusy(format);
    setErr(null);
    try {
      const res = await api.voicegenExport(bookId, chapter.id, { format });
      if (res.saved) setNotice(`Сохранено: ${res.path}`);
    } catch (e) {
      setErr(dialogError(e));
    } finally {
      if (mounted.current) setExportBusy(null);
    }
  };

  const segments = data?.segments ?? [];

  return (
    <Dialog title={`Глава: ${chapter.title}`} onClose={onClose} wide>
      {(err || notice) && (
        <div className="row">
          {notice && <span className="status-ok">{notice}</span>}
          {err && <span className="status-err">{err}</span>}
        </div>
      )}

      {/* Пробный отрывок (ТЗ 5.3): проверка голоса до массовой генерации. */}
      <div className="row">
        <input
          className="input"
          style={{ flex: 1 }}
          value={sampleText}
          maxLength={500}
          onChange={(e) => setSampleText(e.target.value)}
          aria-label="Текст пробного отрывка"
        />
        <button type="button" className="btn btn--ghost" onClick={() => void playSample()} disabled={sampleBusy}>
          {sampleBusy ? 'Синтез…' : 'Вставить пробный отрывок'}
        </button>
      </div>

      {!data ? (
        <p className="placeholder-note">Загрузка…</p>
      ) : (
        <>
          <p className="placeholder-note">
            Модель озвучки: {data.ttsModel ?? 'не выбрана'} · Голос повествования:{' '}
            {data.narratorVoiceName ?? 'не задан'} · Сегментов: {segments.length}
          </p>

          {segments.length === 0 ? (
            <p className="placeholder-note">
              Глава не разбита на сегменты. Сделайте нарезку в «Проект → Озвучка» (шаг 2), затем вернитесь сюда.
            </p>
          ) : (
            <ul className="list">
              {segments.map((seg) => (
                <li key={seg.id} className="list__item">
                  <div className="row">
                    <strong>№ {seg.sort_order + 1}</strong>
                    <span className="badge badge--small">
                      {seg.kind === 'dialogue' ? 'Диалог' : 'Закадровый'}
                      {seg.character_name ? ` · ${seg.character_name}` : ''}
                    </span>
                    <span
                      className={`badge badge--small${
                        seg.state === 'failed' ? ' badge--danger' : seg.state === 'ready' ? ' badge--ok' : ''
                      }`}
                      title={seg.error ?? undefined}
                    >
                      {STATE_LABELS[seg.state]}
                    </span>
                    <span className="placeholder-note">
                      Голос: {seg.voiceName ?? '— не назначен —'}
                      {seg.asset ? ` · ${fmtDuration(seg.asset.duration_ms)}` : ''}
                    </span>
                  </div>
                  <div className="placeholder-note">{segmentPreview(seg.text)}</div>
                  {seg.error && <p className="status-err">{seg.error}</p>}
                  <div className="row row--end">
                    {seg.asset && (
                      <button
                        type="button"
                        className="btn btn--small btn--ghost"
                        onClick={() => void player.play(seg.asset!.id).catch((e) => setErr(dialogError(e)))}
                      >
                        {player.playingId === seg.asset.id ? '⏸ Стоп' : '▶ Слушать'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn--small"
                      onClick={() => void regenerate(seg)}
                      disabled={busySegment === seg.id}
                    >
                      {busySegment === seg.id ? 'Синтез…' : 'Заново'}
                    </button>
                    <button type="button" className="btn btn--small btn--ghost" onClick={() => setEditing(seg)}>
                      Правка
                    </button>
                    <button type="button" className="btn btn--small btn--danger" onClick={() => setTrashAsk(seg)}>
                      В корзину
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          {/* Монтаж главы (ТЗ 5.3: кнопка «Монтаж») + экспорт MP3/WAV. */}
          <div className="card">
            <h3>Монтаж главы</h3>
            <div className="row">
              <label className="field">
                <span>Пауза между сегментами, мс</span>
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={5000}
                  value={pauseMs}
                  onChange={(e) => setPauseMs(e.target.value)}
                />
              </label>
              <label className="field">
                <span>Битрейт MP3, кбит/с</span>
                <input
                  className="input"
                  type="number"
                  min={64}
                  max={320}
                  value={bitrate}
                  onChange={(e) => setBitrate(e.target.value)}
                />
              </label>
              <label className="field">
                <span>
                  <input type="checkbox" checked={normalize} onChange={(e) => setNormalize(e.target.checked)} />{' '}
                  Нормализация громкости
                </span>
              </label>
              <button
                type="button"
                className="btn"
                onClick={() => void runMontage()}
                disabled={montageBusy || segments.length === 0}
              >
                {montageBusy ? 'Сборка…' : 'Монтаж'}
              </button>
            </div>
            {data.masterAssetId != null ? (
              <div className="row">
                <span className="status-ok">
                  Мастер собран: {fmtDuration(data.masterDurationMs)}
                </span>
                <button
                  type="button"
                  className="btn btn--small btn--ghost"
                  onClick={() => void player.play(data.masterAssetId!).catch((e) => setErr(dialogError(e)))}
                >
                  {player.playingId === data.masterAssetId ? '⏸ Стоп' : '▶ Слушать мастер'}
                </button>
                <button
                  type="button"
                  className="btn btn--small"
                  onClick={() => void runExport('mp3')}
                  disabled={exportBusy !== null}
                >
                  {exportBusy === 'mp3' ? 'Кодирование…' : 'Экспорт MP3'}
                </button>
                <button
                  type="button"
                  className="btn btn--small btn--ghost"
                  onClick={() => void runExport('wav')}
                  disabled={exportBusy !== null}
                >
                  {exportBusy === 'wav' ? 'Сохранение…' : 'Экспорт WAV'}
                </button>
              </div>
            ) : (
              <p className="placeholder-note">Мастер ещё не собран — нажмите «Монтаж».</p>
            )}
          </div>

          <div className="row row--end">
            <button type="button" className="btn btn--ghost" onClick={() => setTrashOpen(true)}>
              Корзина сегментов
            </button>
            <button type="button" className="btn btn--ghost" onClick={onClose}>
              Закрыть
            </button>
          </div>
        </>
      )}

      {editing && data && (
        <SegmentEditDialog
          segment={editing}
          voices={voices}
          narratorVoiceId={data.narratorVoiceId}
          onClose={() => setEditing(null)}
          onSaved={() => {
            void reload();
            onChanged();
          }}
        />
      )}
      {trashAsk && (
        <ConfirmDialog
          title="Удалить сегмент?"
          message="Сегмент будет перемещён в корзину: текст и файл сохраняются, восстановление возможно до опустошения корзины."
          confirmLabel="В корзину"
          danger
          onConfirm={async () => {
            await api.voicegenTrashSegment(trashAsk.id);
            await reload();
            onChanged();
          }}
          onClose={() => setTrashAsk(null)}
        />
      )}
      {trashOpen && (
        <TrashDialog
          bookId={bookId}
          chapters={[chapter]}
          onClose={() => setTrashOpen(false)}
          onChanged={() => {
            void reload();
            onChanged();
          }}
        />
      )}
      {/* book используется для заголовка/будущих подписей */}
      <span style={{ display: 'none' }}>{book.title}</span>
    </Dialog>
  );
}

// --- экран -------------------------------------------------------------------------

export default function AudioScreen({ initialBookId, onOpenModels }: AudioScreenProps) {
  const [books, setBooks] = useState<BookView[]>([]);
  const [bookId, setBookId] = useState<number | null>(initialBookId);
  const [tab, setTab] = useState<TabId>('voice');
  const [state, setState] = useState<VoicegenState | null>(null);
  const [voices, setVoices] = useState<VoiceView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [progress, setProgress] = useState<VoicegenProgressEvent | null>(null);
  const [doneEvent, setDoneEvent] = useState<VoicegenDoneEvent | null>(null);
  const [editorChapterId, setEditorChapterId] = useState<number | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [trashOpen, setTrashOpen] = useState(false);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Список книг (селектор экрана).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const lib = await api.listLibrary();
        if (cancelled) return;
        const list = lib?.books ?? [];
        setBooks(list);
        setBookId((prev) => {
          if (prev != null && list.some((b) => b.id === prev)) return prev;
          return initialBookId != null && list.some((b) => b.id === initialBookId) ? initialBookId : list[0]?.id ?? null;
        });
      } catch (e) {
        if (!cancelled) setError(dialogError(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialBookId]);

  const book = books.find((b) => b.id === bookId) ?? null;

  const reloadState = useCallback(async () => {
    if (bookId == null) return;
    try {
      const st = await api.voicegenState(bookId);
      if (mounted.current) {
        setState(st);
        setError(null);
      }
    } catch (e) {
      if (mounted.current) setError(dialogError(e));
    }
  }, [bookId]);

  const reloadVoices = useCallback(async () => {
    if (bookId == null) return;
    try {
      const list = await api.listVoices(bookId);
      if (mounted.current) setVoices(list);
    } catch {
      /* голоса не критичны для сводки */
    }
  }, [bookId]);

  useEffect(() => {
    void reloadState();
    void reloadVoices();
  }, [reloadState, reloadVoices]);

  // События генерации (WP18): прогресс, завершение главы, ошибки.
  useEffect(() => {
    if (bookId == null) return undefined;
    const offProgress = api.onVoicegenProgress((p) => {
      if (p.bookId !== bookId || !mounted.current) return;
      setProgress(p);
    });
    const offDone = api.onVoicegenDone((p) => {
      if (p.bookId !== bookId || !mounted.current) return;
      setProgress(null);
      setDoneEvent(p);
      setReloadToken((t) => t + 1);
      void reloadState();
    });
    const offError = api.onVoicegenError((p) => {
      if (p.bookId !== bookId || !mounted.current) return;
      setProgress(null);
      setError(p.message);
    });
    return () => {
      offProgress?.();
      offDone?.();
      offError?.();
    };
  }, [bookId, reloadState]);

  const startGeneration = async (ch: VoicegenChapterSummary) => {
    setNotice(null);
    setError(null);
    try {
      await api.voicegenGenerate(bookId!, ch.id);
      setDoneEvent(null);
      setNotice(`Глава «${ch.title}»: генерация запущена (${ch.total} сегментов)`);
    } catch (e) {
      setError(dialogError(e));
    }
  };

  const stopGeneration = async () => {
    if (!progress) return;
    try {
      await api.voicegenStop(progress.requestId);
    } catch (e) {
      setError(dialogError(e));
    }
  };

  const setNarrator = async (value: string) => {
    if (bookId == null) return;
    setNotice(null);
    setError(null);
    try {
      await api.voicegenSetNarrator(bookId, value === '' ? null : Number(value));
      await reloadState();
      setNotice(value === '' ? 'Голос повествования сброшен' : 'Голос повествования назначен');
    } catch (e) {
      setError(dialogError(e));
    }
  };

  if (books.length === 0) {
    return (
      <section className="screen">
        <h1>Аудио</h1>
        <div className="card">
          <p className="placeholder-note">
            Книг пока нет. Создайте книгу в «Библиотеке» — она появится в списке озвучки.
          </p>
        </div>
      </section>
    );
  }

  const editorChapter = state?.chapters.find((c) => c.id === editorChapterId) ?? null;
  const progressChapter = progress ? state?.chapters.find((c) => c.id === progress.chapterId) ?? null : null;
  const percent = progress && progress.total > 0 ? Math.round(((progress.index - 0.5) / progress.total) * 100) : 0;

  return (
    <section className="screen">
      <div className="row">
        <h1 style={{ margin: 0 }}>Аудио</h1>
        <label className="field" style={{ marginLeft: 'auto', minWidth: 260 }}>
          <span>Книга</span>
          <select
            className="input"
            value={bookId ?? ''}
            onChange={(e) => {
              setBookId(Number(e.target.value));
              setEditorChapterId(null);
              setDoneEvent(null);
              setProgress(null);
            }}
          >
            {books.map((b) => (
              <option key={b.id} value={b.id}>
                {b.title}
                {b.series_name ? ` · ${b.series_name}` : ''}
              </option>
            ))}
          </select>
        </label>
      </div>

      {(notice || error) && (
        <div className="row">
          {notice && <span className="status-ok">{notice}</span>}
          {error && <span className="status-err">{error}</span>}
        </div>
      )}

      <nav className="project-tabs" aria-label="Разделы экрана «Аудио»">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`project-tabs__tab${tab === t.id ? ' project-tabs__tab--active' : ''}`}
            aria-current={tab === t.id ? 'page' : undefined}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </nav>

      {tab === 'music' && <MusicTab bookId={bookId} chapters={state?.chapters ?? []} />}
      {tab === 'voices' && book && <VoicesPanel book={book} onChanged={() => void reloadVoices()} />}

      {tab === 'voice' && (
        <>
          {/* Параметры озвучки книги. */}
          <div className="card">
            <div className="row">
              <div className="field" style={{ flex: 1 }}>
                <span>Модель озвучки</span>
                {state?.ttsModel ? (
                  <span className="status-ok">{state.ttsModel}</span>
                ) : (
                  <span className="status-err">
                    не выбрана — <button type="button" className="btn btn--small btn--ghost" onClick={onOpenModels}>открыть «Модели»</button>
                  </span>
                )}
              </div>
              <label className="field" style={{ flex: 1 }}>
                <span>Голос повествования</span>
                <select
                  className="input"
                  value={state?.narratorVoiceId != null ? String(state.narratorVoiceId) : ''}
                  onChange={(e) => void setNarrator(e.target.value)}
                >
                  <option value="">— Не задан —</option>
                  {voices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name}
                      {v.book_id === null ? ' (глобальный)' : ''}
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" className="btn btn--ghost" onClick={() => setTrashOpen(true)}>
                Корзина{state && state.trashCount > 0 ? ` (${state.trashCount})` : ''}
              </button>
            </div>
          </div>

          {/* Прогресс активной генерации. */}
          {progress && (
            <div className="card">
              <div className="row">
                <strong>
                  Генерация: {progressChapter ? progressChapter.title : `Глава ${progress.chapterId}`} — {progress.index}/{progress.total}
                </strong>
                <button type="button" className="btn btn--small btn--danger" onClick={() => void stopGeneration()}>
                  Остановить
                </button>
              </div>
              <div
                className="progress"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                style={{ width: '100%', background: 'rgba(127,127,127,0.25)', borderRadius: 4, height: 8 }}
              >
                <div style={{ width: `${percent}%`, height: '100%', borderRadius: 4, background: 'currentColor' }} />
              </div>
              {progress.phase === 'fail' && progress.error && <p className="status-err">{progress.error}</p>}
            </div>
          )}

          {doneEvent && !progress && (
            <div className="card">
              <span className={doneEvent.failed > 0 ? 'status-err' : 'status-ok'}>
                Глава озвучена: готово {doneEvent.ok}, пропущено {doneEvent.skipped}
                {doneEvent.failed > 0 ? `, ошибок ${doneEvent.failed}` : ''}
                {doneEvent.stopped ? ' (остановлено)' : ''} · {fmtDuration(doneEvent.elapsedMs)}
              </span>
            </div>
          )}

          {/* Список глав. */}
          <div className="card">
            {state === null ? (
              <p className="placeholder-note">Загрузка…</p>
            ) : state.chapters.length === 0 ? (
              <p className="placeholder-note">
                У книги нет глав. Добавьте структуру в «Проект», затем разбейте главу на сегменты во вкладке
                «Озвучка» проекта.
              </p>
            ) : (
              <ul className="list">
                {state.chapters.map((ch) => {
                  const running = progress?.chapterId === ch.id;
                  return (
                    <li key={ch.id} className="list__item">
                      <div className="row">
                        <strong>{ch.title}</strong>
                        <span className="badge badge--small">{ch.actName}</span>
                        <span className={`badge badge--small${ch.failed > 0 ? ' badge--danger' : ch.ready === ch.total && ch.total > 0 ? ' badge--ok' : ''}`}>
                          {ch.ready}/{ch.total} готово
                        </span>
                        {ch.failed > 0 && <span className="badge badge--small badge--danger">ошибок: {ch.failed}</span>}
                        {ch.masterAssetId != null && <span className="badge badge--small">мастер</span>}
                        <span className="row row--end" style={{ marginLeft: 'auto' }}>
                          {running ? (
                            <button type="button" className="btn btn--small btn--danger" onClick={() => void stopGeneration()}>
                              Остановить
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn btn--small"
                              onClick={() => void startGeneration(ch)}
                              disabled={ch.total === 0 || progress !== null || !state.ttsModel}
                              title={
                                !state.ttsModel
                                  ? 'Сначала выберите модель озвучки'
                                  : ch.total === 0
                                    ? 'Глава не разбита на сегменты'
                                    : undefined
                              }
                            >
                              Озвучить
                            </button>
                          )}
                          <button type="button" className="btn btn--small btn--ghost" onClick={() => setEditorChapterId(ch.id)}>
                            Сегменты и монтаж
                          </button>
                        </span>
                      </div>
                      {ch.total === 0 && (
                        <p className="placeholder-note">
                          Нет сегментов — нарезайте в «Проект → Озвучка» (шаг 2).
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </>
      )}

      {editorChapterId != null && editorChapter && book && (
        <ChapterEditorDialog
          bookId={book.id}
          book={book}
          chapter={editorChapter}
          voices={voices}
          reloadToken={reloadToken}
          onClose={() => setEditorChapterId(null)}
          onChanged={() => void reloadState()}
        />
      )}
      {trashOpen && book && state && (
        <TrashDialog bookId={book.id} chapters={state.chapters} onClose={() => setTrashOpen(false)} onChanged={() => void reloadState()} />
      )}
    </section>
  );
}