// typed-обёртка над window.api (см. src/main/preload.js).
// Вне Electron (запуск Vite в браузере) api отсутствует — возвращаем null.

export interface AppInfo {
  name: string;
  version: string;
  electron: string;
  chrome: string;
  node: string;
  userData: string;
  platform: string;
}

export interface DbStatus {
  ok: boolean;
  path?: string;
  userVersion?: number;
  schemaVersion?: string | null;
  journalMode?: string;
  tables?: number;
  tableNames?: string[];
  triggers?: number;
  error?: string;
}

// --- WP2: библиотека (ТЗ 5.1.1) ---

export interface SeriesView {
  id: number;
  name: string;
  sort_order: number;
  cover_image_id: number | null;
  created_at: string;
  updated_at: string;
  book_count: number;
}

/** '[v9]' Счётчики серийных сущностей (для диалога удаления серии). */
export interface SeriesStats {
  characters: number;
  categories: number;
  elements: number;
  plotlines: number;
  relationships: number;
}

export interface BookView {
  id: number;
  title: string;
  series_id: number | null;
  series_name: string | null;
  cover_image_id: number | null;
  created_at: string;
  updated_at: string;
  /** Отладка №5: числа глав/сцен (library:list) — для меню «Импорт…» у пустой книги. */
  chapter_count?: number;
  scene_count?: number;
}

export interface LibraryData {
  series: SeriesView[];
  books: BookView[];
}

interface LibraryApi {
  list: () => Promise<LibraryData>;
  createSeries: (name: string) => Promise<SeriesView>;
  renameSeries: (id: number, name: string) => Promise<SeriesView>;
  deleteSeries: (id: number) => Promise<void>;
  /** '[v9]' Счётчики серийных сущностей (для диалога удаления серии). */
  seriesStats: (id: number) => Promise<SeriesStats>;
  createBook: (data: { title: string; seriesId: number | null }) => Promise<BookView>;
  renameBook: (id: number, title: string) => Promise<BookView>;
  moveBook: (id: number, seriesId: number | null) => Promise<BookView>;
  deleteBook: (id: number) => Promise<void>;
  pickCover: (bookId: number) => Promise<{ imageId: number; dataUrl: string } | null>;
  // WP13: обложки серий (план фаза 2 §3).
  pickSeriesCover: (seriesId: number) => Promise<{ imageId: number; dataUrl: string } | null>;
  setSeriesCover: (seriesId: number, assetId: number) => Promise<{
    seriesId: number;
    coverImageId: number;
    dataUrl: string | null;
  }>;
  resetSeriesCover: (seriesId: number) => Promise<{ seriesId: number; coverImageId: null }>;
  readImage: (imageId: number) => Promise<string | null>;
}

// --- WP4: концепция, основы мира, персонажи и связи (ТЗ 5.1.2–5.1.4) ---

/** 8 полей концепции книги (ТЗ 5.1.2). */
export type ConceptField =
  | 'genre'
  | 'audience'
  | 'logline'
  | 'theme'
  | 'mood'
  | 'setting'
  | 'protagonist'
  | 'conflict';

export interface ConceptView {
  book_id: number;
  fields: Record<ConceptField, string>;
  filled: number;
  total: number;
  percent: number;
  ready: boolean;
  updated_at: string | null;
}

export interface WorldCategoryView {
  id: number;
  /** '[v9]' Ровно одна область: книга ИЛИ серия. */
  book_id: number | null;
  series_id: number | null;
  name: string;
  sort_order: number;
  element_count: number;
}

export interface WorldElementView {
  id: number;
  /** '[v9]' Ровно одна область: книга ИЛИ серия. */
  book_id: number | null;
  series_id: number | null;
  category_id: number | null;
  category_name: string | null;
  title: string;
  body: string;
  enabled: boolean;
  image_asset_id: number | null;
  is_draft: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface WorldData {
  categories: WorldCategoryView[];
  elements: WorldElementView[];
}

export interface CharacterView {
  id: number;
  /** '[v9]' Ровно одна область: книга ИЛИ серия (серийный персонаж виден
   * во всех книгах серии и попадает в их контекст ИИ). */
  book_id: number | null;
  series_id: number | null;
  name: string;
  role: string;
  bio: string;
  portrait_image_id: number | null;
  /** Голос озвучки (WP16): character.voice_id; null — голос не назначен. */
  voice_id: number | null;
  /** Имя голоса (пустая строка, если голос не назначен). */
  voice_name: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
  attribute_count: number;
  relationship_count: number;
}

export interface AttributeView {
  id: number;
  character_id: number;
  title: string;
  body: string;
  enabled: boolean;
  is_draft: boolean;
  sort_order: number;
}

export interface RelationshipView {
  id: number;
  /** '[v9]' Ровно одна область: книга ИЛИ серия. */
  book_id: number | null;
  series_id: number | null;
  from_char_id: number;
  to_char_id: number;
  from_name: string;
  to_name: string;
  type: string;
  label: string;
  color: string;
  created_at: string;
}

export interface CharacterRelationshipView extends RelationshipView {
  other_name: string;
  direction: 'in' | 'out';
}

export interface CharacterData {
  characters: CharacterView[];
  relationships: RelationshipView[];
}

/** Голос озвучки (WP16): описание тембра/характера/манеры речи уходит в
 * запрос TTS-модели (решение О5). book_id=null — глобальный голос: виден
 * и доступен всем книгам. */
export interface VoiceView {
  id: number;
  book_id: number | null;
  name: string;
  description: string;
  source: 'cloud' | 'local';
  /** «Создать свой голос» — запись с описанием (все голоса БД создаёт пользователь). */
  is_custom: boolean;
  /** Сколько персонажей используют этот голос. */
  character_count: number;
  created_at: string;
}

interface ConceptApi {
  get: (bookId: number) => Promise<ConceptView>;
  save: (bookId: number, data: Partial<Record<ConceptField, string>>) => Promise<ConceptView>;
}

interface WorldApi {
  get: (bookId: number) => Promise<WorldData>;
  createCategory: (bookId: number, name: string) => Promise<WorldCategoryView>;
  renameCategory: (id: number, name: string) => Promise<WorldCategoryView>;
  deleteCategory: (id: number) => Promise<void>;
  createElement: (bookId: number, categoryId: number | null) => Promise<WorldElementView>;
  updateElement: (
    id: number,
    data: {
      title?: string;
      body?: string;
      category_id?: number | null;
      enabled?: boolean;
      is_draft?: boolean;
    }
  ) => Promise<WorldElementView>;
  reorderElements: (bookId: number, orderedIds: number[]) => Promise<void>;
  deleteElement: (id: number) => Promise<void>;
  pickImage: (elementId: number) => Promise<{ imageId: number; dataUrl: string } | null>;
  removeImage: (elementId: number) => Promise<WorldElementView>;
  // '[v9] Серийная база знаний': мир серии.
  getSeries: (seriesId: number) => Promise<WorldData>;
  createSeriesCategory: (seriesId: number, name: string) => Promise<WorldCategoryView>;
  createSeriesElement: (seriesId: number, categoryId: number | null) => Promise<WorldElementView>;
  reorderSeriesElements: (seriesId: number, orderedIds: number[]) => Promise<void>;
  // '[v10] Копирование карточек (решение №30)': элементы мира книга↔цикл.
  copyElementToSeries: (elementId: number) => Promise<WorldElementView>;
  copySeriesElementToBook: (elementId: number, bookId: number) => Promise<WorldElementView>;
}

interface CharactersApi {
  list: (bookId: number) => Promise<CharacterView[]>;
  create: (bookId: number, name?: string) => Promise<CharacterView>;
  update: (id: number, data: { name?: string; role?: string; bio?: string }) => Promise<CharacterView>;
  remove: (id: number) => Promise<void>;
  pickPortrait: (characterId: number) => Promise<{ imageId: number; dataUrl: string } | null>;
  removePortrait: (characterId: number) => Promise<CharacterView>;
  listAttributes: (characterId: number) => Promise<AttributeView[]>;
  createAttribute: (characterId: number, title?: string) => Promise<AttributeView>;
  updateAttribute: (
    id: number,
    data: { title?: string; body?: string; enabled?: boolean; is_draft?: boolean }
  ) => Promise<AttributeView>;
  deleteAttribute: (id: number) => Promise<void>;
  listRelationships: (bookId: number) => Promise<RelationshipView[]>;
  relationshipsOf: (characterId: number) => Promise<CharacterRelationshipView[]>;
  createRelationship: (data: {
    bookId?: number;
    seriesId?: number;
    fromId: number;
    toId: number;
    color?: string;
    type?: string;
    label?: string;
  }) => Promise<RelationshipView>;
  deleteRelationship: (id: number) => Promise<void>;
  // '[v9] Серийная база знаний': персонажи и связи серии.
  listSeries: (seriesId: number) => Promise<CharacterView[]>;
  createSeries: (seriesId: number, name?: string) => Promise<CharacterView>;
  listForBook: (bookId: number) => Promise<CharacterView[]>;
  listSeriesRelationships: (seriesId: number) => Promise<RelationshipView[]>;
  // '[v10] Копирование карточек (решение №30)': персонажи книга↔цикл.
  copyToSeries: (characterId: number) => Promise<CharacterView>;
  copySeriesToBook: (characterId: number, bookId: number) => Promise<CharacterView>;
}

interface VoicesApi {
  list: (bookId: number) => Promise<VoiceView[]>;
  create: (data: {
    bookId?: number | null;
    name?: string;
    description?: string;
    source?: 'cloud' | 'local';
    isCustom?: boolean;
  }) => Promise<VoiceView>;
  update: (
    id: number,
    patch: {
      name?: string;
      description?: string;
      source?: 'cloud' | 'local';
      bookId?: number | null;
    }
  ) => Promise<VoiceView>;
  remove: (id: number) => Promise<{ deleted: boolean; id: number }>;
  setCharacter: (
    characterId: number,
    voiceId: number | null
  ) => Promise<{ id: number; voice_id: number | null }>;
}

interface CabinetApi {
  appInfo: () => Promise<AppInfo>;
  dbStatus: () => Promise<DbStatus>;
  openDataFolder: () => Promise<string>;
  library: LibraryApi;
  structure: StructureApi;
  concept: ConceptApi;
  world: WorldApi;
  characters: CharactersApi;
  voices: VoicesApi;
  /** WP17: мастер подготовки озвучки (нарезка + группировка). */
  narration: NarrationApi;
  /** WP18: конвейер озвучки (генерация WAV, монтаж главы, экспорт MP3/WAV). */
  voicegen: VoicegenApi;
  /** WP19: музыка — WAV-дорожки (загрузка, привязка к главе, громкость; сведение в мастер — voicegen.montage). */
  music: MusicApi;
  ai: AiApi;
  styles: StylesApi;
  gen: GenApi;
  prompts: PromptsApi;
  smart: SmartApi;
  sync: SyncApi;
  bookImport: BookImportApi;
  images: ImagesApi;
  studio: StudioApi;
  audio: AudioApi;
  tts: TtsApi;
  appsettings: AppSettingsApi;
  backups: BackupsApi;
  exportBook: (req: ExportRequest) => Promise<ExportResult>;
  copyBook: (bookId: number) => Promise<BookView>;
  onMenuAbout: (callback: () => void) => () => void;
}

const api = (window as unknown as { api?: CabinetApi }).api;

export const isElectron = api !== undefined;

export const getAppInfo = (): Promise<AppInfo | null> =>
  api ? api.appInfo() : Promise.resolve(null);

export const getDbStatus = (): Promise<DbStatus | null> =>
  api ? api.dbStatus() : Promise.resolve(null);

export const openDataFolder = (): void => {
  void api?.openDataFolder();
};

// --- WP2: обёртки над library API ---

function requireLibrary(): LibraryApi {
  if (!api) throw new Error('Библиотека недоступна: приложение запущено вне Electron');
  return api.library;
}

export const listLibrary = (): Promise<LibraryData | null> =>
  api ? api.library.list() : Promise.resolve(null);

export const createSeries = (name: string): Promise<SeriesView> =>
  requireLibrary().createSeries(name);

export const renameSeries = (id: number, name: string): Promise<SeriesView> =>
  requireLibrary().renameSeries(id, name);

export const deleteSeries = (id: number): Promise<void> => requireLibrary().deleteSeries(id);

/** '[v9]' Счётчики серийных сущностей для диалога удаления серии. */
export const seriesStats = (id: number): Promise<SeriesStats> => requireLibrary().seriesStats(id);

export const createBook = (data: { title: string; seriesId: number | null }): Promise<BookView> =>
  requireLibrary().createBook(data);

export const renameBook = (id: number, title: string): Promise<BookView> =>
  requireLibrary().renameBook(id, title);

export const moveBook = (id: number, seriesId: number | null): Promise<BookView> =>
  requireLibrary().moveBook(id, seriesId);

export const deleteBook = (id: number): Promise<void> => requireLibrary().deleteBook(id);

export const pickBookCover = (bookId: number): Promise<{ imageId: number; dataUrl: string } | null> =>
  requireLibrary().pickCover(bookId);

// --- WP13: обложки серий (план фаза 2 §3) ---

export const pickSeriesCover = (seriesId: number): Promise<{ imageId: number; dataUrl: string } | null> =>
  requireLibrary().pickSeriesCover(seriesId);

export const setSeriesCoverAsset = (req: {
  seriesId: number;
  assetId: number;
}): Promise<{ seriesId: number; coverImageId: number; dataUrl: string | null }> =>
  requireLibrary().setSeriesCover(req.seriesId, req.assetId);

export const resetSeriesCoverAsset = (seriesId: number): Promise<{ seriesId: number; coverImageId: null }> =>
  requireLibrary().resetSeriesCover(seriesId);

export const readImage = (imageId: number): Promise<string | null> =>
  requireLibrary().readImage(imageId);

// --- WP3: структура книги (ТЗ 5.1.5, 5.1.8) ---

export interface SceneView {
  id: number;
  chapter_id: number;
  title: string;
  synopsis: string | null;
  content_json: string | null;
  content_text: string;
  word_count: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface SceneLeaf {
  id: number;
  chapter_id: number;
  title: string;
  synopsis: string | null;
  word_count: number;
  sort_order: number;
  updated_at: string;
  char_count: number;
  preview: string | null;
}

export interface KeyPointView {
  id: number;
  chapter_id: number;
  plotline_id: number;
  plotline_name?: string;
  title: string;
  description: string | null;
  sort_order: number;
}

export interface ChapterLeaf {
  id: number;
  act_id: number;
  title: string;
  synopsis: string | null;
  word_count: number;
  sort_order: number;
  scene_count: number;
  char_count: number;
  scenes: SceneLeaf[];
  key_points: KeyPointView[];
}

export interface ActLeaf {
  id: number;
  plotline_id: number;
  name: string;
  sort_order: number;
  chapters: ChapterLeaf[];
}

export interface PlotlineLeaf {
  id: number;
  name: string;
  description: string | null;
  sort_order: number;
  acts: ActLeaf[];
}

/** '[v9]' Сюжетная линия серии (без актов — сквозная линия цикла). */
export interface SeriesPlotlineView {
  id: number;
  series_id: number;
  name: string;
  description: string | null;
  sort_order: number;
}

export interface StructureTree {
  plotlines: PlotlineLeaf[];
}

export interface SceneVersionView {
  id: number;
  origin: string;
  comment: string | null;
  char_count: number;
  created_at: string;
}

export interface LastSceneView {
  id: number;
  title: string;
  chapter_id: number;
  chapter_title: string;
  act_id: number;
  plotline_id: number;
}

interface StructureApi {
  tree: (bookId: number) => Promise<StructureTree>;
  createPlotline: (bookId: number, name: string, description: string) => Promise<PlotlineLeaf>;
  updatePlotline: (id: number, name: string, description: string) => Promise<PlotlineLeaf>;
  deletePlotline: (id: number) => Promise<void>;
  reorderPlotlines: (bookId: number, orderedIds: number[]) => Promise<void>;
  // '[v9] Серийная база знаний': сюжетные линии серии.
  listSeriesPlotlines: (seriesId: number) => Promise<SeriesPlotlineView[]>;
  createSeriesPlotline: (seriesId: number, name: string, description: string) => Promise<SeriesPlotlineView>;
  // '[v10] Копирование карточек (решение №30)': события книга↔цикл.
  copyPlotlineToSeries: (plotlineId: number) => Promise<SeriesPlotlineView>;
  copySeriesPlotlineToBook: (plotlineId: number, bookId: number) => Promise<PlotlineLeaf>;
  createAct: (plotlineId: number, name: string) => Promise<ActLeaf>;
  updateAct: (id: number, name: string) => Promise<ActLeaf>;
  deleteAct: (id: number) => Promise<void>;
  reorderActs: (plotlineId: number, orderedIds: number[]) => Promise<void>;
  createChapter: (actId: number, title: string, synopsis: string) => Promise<ChapterLeaf>;
  updateChapter: (id: number, title: string, synopsis: string) => Promise<ChapterLeaf>;
  deleteChapter: (id: number) => Promise<void>;
  reorderChapters: (actId: number, orderedIds: number[]) => Promise<void>;
  createScene: (chapterId: number, title: string, synopsis: string) => Promise<SceneView>;
  updateScene: (id: number, title: string, synopsis: string) => Promise<SceneView>;
  deleteScene: (id: number) => Promise<void>;
  reorderScenes: (chapterId: number, orderedIds: number[]) => Promise<void>;
  moveScene: (sceneId: number, chapterId: number) => Promise<SceneView>;
  getScene: (id: number) => Promise<SceneView>;
  saveScene: (id: number, contentJson: string, contentText: string) => Promise<SceneView>;
  lastScene: (bookId: number) => Promise<LastSceneView | null>;
  createKeyPoint: (chapterId: number, plotlineId: number, title: string, description: string) => Promise<KeyPointView>;
  updateKeyPoint: (id: number, title: string, description: string, plotlineId: number | null) => Promise<KeyPointView>;
  deleteKeyPoint: (id: number) => Promise<void>;
  moveKeyPoint: (id: number, chapterId: number) => Promise<KeyPointView>;
  reorderKeyPoints: (chapterId: number, orderedIds: number[]) => Promise<void>;
  listVersions: (sceneId: number) => Promise<SceneVersionView[]>;
  saveVersion: (sceneId: number, comment: string, origin?: string) => Promise<SceneVersionView>;
  restoreVersion: (versionId: number) => Promise<SceneView>;
}

function requireStructure(): StructureApi {
  if (!api) throw new Error('Структура недоступна: приложение запущено вне Electron');
  return api.structure;
}

export const getTree = (bookId: number): Promise<StructureTree | null> =>
  api ? api.structure.tree(bookId) : Promise.resolve(null);

export const createPlotline = (bookId: number, name = '', description = ''): Promise<PlotlineLeaf> =>
  requireStructure().createPlotline(bookId, name, description);

export const updatePlotline = (id: number, name: string, description = ''): Promise<PlotlineLeaf> =>
  requireStructure().updatePlotline(id, name, description);

export const deletePlotline = (id: number): Promise<void> => requireStructure().deletePlotline(id);

export const reorderPlotlines = (bookId: number, orderedIds: number[]): Promise<void> =>
  requireStructure().reorderPlotlines(bookId, orderedIds);

// '[v9] Серийная база знаний': сюжетные линии серии.
export const listSeriesPlotlines = (seriesId: number): Promise<SeriesPlotlineView[]> =>
  requireStructure().listSeriesPlotlines(seriesId);

export const createSeriesPlotline = (
  seriesId: number,
  name = '',
  description = ''
): Promise<SeriesPlotlineView> => requireStructure().createSeriesPlotline(seriesId, name, description);

// '[v10] Копирование карточек (решение №30)': события книга↔цикл.
export const copyPlotlineToSeries = (plotlineId: number): Promise<SeriesPlotlineView> =>
  requireStructure().copyPlotlineToSeries(plotlineId);

export const copySeriesPlotlineToBook = (
  plotlineId: number,
  bookId: number
): Promise<PlotlineLeaf> => requireStructure().copySeriesPlotlineToBook(plotlineId, bookId);

export const createAct = (plotlineId: number, name = ''): Promise<ActLeaf> =>
  requireStructure().createAct(plotlineId, name);

export const updateAct = (id: number, name: string): Promise<ActLeaf> =>
  requireStructure().updateAct(id, name);

export const deleteAct = (id: number): Promise<void> => requireStructure().deleteAct(id);

export const reorderActs = (plotlineId: number, orderedIds: number[]): Promise<void> =>
  requireStructure().reorderActs(plotlineId, orderedIds);

export const createChapter = (actId: number, title = '', synopsis = ''): Promise<ChapterLeaf> =>
  requireStructure().createChapter(actId, title, synopsis);

export const updateChapter = (id: number, title: string, synopsis = ''): Promise<ChapterLeaf> =>
  requireStructure().updateChapter(id, title, synopsis);

export const deleteChapter = (id: number): Promise<void> => requireStructure().deleteChapter(id);

export const reorderChapters = (actId: number, orderedIds: number[]): Promise<void> =>
  requireStructure().reorderChapters(actId, orderedIds);

export const createScene = (chapterId: number, title = '', synopsis = ''): Promise<SceneView> =>
  requireStructure().createScene(chapterId, title, synopsis);

export const updateScene = (id: number, title: string, synopsis = ''): Promise<SceneView> =>
  requireStructure().updateScene(id, title, synopsis);

export const deleteScene = (id: number): Promise<void> => requireStructure().deleteScene(id);

export const reorderScenes = (chapterId: number, orderedIds: number[]): Promise<void> =>
  requireStructure().reorderScenes(chapterId, orderedIds);

export const moveScene = (sceneId: number, chapterId: number): Promise<SceneView> =>
  requireStructure().moveScene(sceneId, chapterId);

export const getScene = (id: number): Promise<SceneView> => requireStructure().getScene(id);

export const saveScene = (id: number, contentJson: string, contentText: string): Promise<SceneView> =>
  requireStructure().saveScene(id, contentJson, contentText);

export const getLastScene = (bookId: number): Promise<LastSceneView | null> =>
  api ? api.structure.lastScene(bookId) : Promise.resolve(null);

export const createKeyPoint = (
  chapterId: number,
  plotlineId: number,
  title = '',
  description = ''
): Promise<KeyPointView> => requireStructure().createKeyPoint(chapterId, plotlineId, title, description);

export const updateKeyPoint = (
  id: number,
  title: string,
  description = '',
  plotlineId: number | null = null
): Promise<KeyPointView> => requireStructure().updateKeyPoint(id, title, description, plotlineId);

export const deleteKeyPoint = (id: number): Promise<void> => requireStructure().deleteKeyPoint(id);

export const moveKeyPoint = (id: number, chapterId: number): Promise<KeyPointView> =>
  requireStructure().moveKeyPoint(id, chapterId);

export const reorderKeyPoints = (chapterId: number, orderedIds: number[]): Promise<void> =>
  requireStructure().reorderKeyPoints(chapterId, orderedIds);

export const listSceneVersions = (sceneId: number): Promise<SceneVersionView[]> =>
  requireStructure().listVersions(sceneId);

export const saveSceneVersion = (
  sceneId: number,
  comment: string,
  origin?: string
): Promise<SceneVersionView> => requireStructure().saveVersion(sceneId, comment, origin);

export const restoreSceneVersion = (versionId: number): Promise<SceneView> =>
  requireStructure().restoreVersion(versionId);

// Подписка на пункт меню «О программе» (S0.5). Возвращает функцию отписки.
export const onMenuAbout = (callback: () => void): (() => void) | undefined =>
  api?.onMenuAbout(callback);

// --- WP4: обёртки над concept/world/characters API ---

function requireConcept(): ConceptApi {
  if (!api) throw new Error('Концепция недоступна: приложение запущено вне Electron');
  return api.concept;
}

export const getConcept = (bookId: number): Promise<ConceptView> => requireConcept().get(bookId);

export const saveConcept = (
  bookId: number,
  data: Partial<Record<ConceptField, string>>
): Promise<ConceptView> => requireConcept().save(bookId, data);

function requireWorld(): WorldApi {
  if (!api) throw new Error('Основы мира недоступны: приложение запущено вне Electron');
  return api.world;
}

export const getWorld = (bookId: number): Promise<WorldData> => requireWorld().get(bookId);

export const createWorldCategory = (bookId: number, name: string): Promise<WorldCategoryView> =>
  requireWorld().createCategory(bookId, name);

export const renameWorldCategory = (id: number, name: string): Promise<WorldCategoryView> =>
  requireWorld().renameCategory(id, name);

export const deleteWorldCategory = (id: number): Promise<void> => requireWorld().deleteCategory(id);

export const createWorldElement = (
  bookId: number,
  categoryId: number | null
): Promise<WorldElementView> => requireWorld().createElement(bookId, categoryId);

export const updateWorldElement = (
  id: number,
  data: {
    title?: string;
    body?: string;
    category_id?: number | null;
    enabled?: boolean;
    is_draft?: boolean;
  }
): Promise<WorldElementView> => requireWorld().updateElement(id, data);

export const reorderWorldElements = (bookId: number, orderedIds: number[]): Promise<void> =>
  requireWorld().reorderElements(bookId, orderedIds);

export const deleteWorldElement = (id: number): Promise<void> => requireWorld().deleteElement(id);

export const pickWorldElementImage = (
  elementId: number
): Promise<{ imageId: number; dataUrl: string } | null> => requireWorld().pickImage(elementId);

export const removeWorldElementImage = (elementId: number): Promise<WorldElementView> =>
  requireWorld().removeImage(elementId);

// '[v9] Серийная база знаний': мир серии.
export const getSeriesWorld = (seriesId: number): Promise<WorldData> => requireWorld().getSeries(seriesId);

export const createSeriesWorldCategory = (seriesId: number, name: string): Promise<WorldCategoryView> =>
  requireWorld().createSeriesCategory(seriesId, name);

export const createSeriesWorldElement = (
  seriesId: number,
  categoryId: number | null
): Promise<WorldElementView> => requireWorld().createSeriesElement(seriesId, categoryId);

export const reorderSeriesWorldElements = (seriesId: number, orderedIds: number[]): Promise<void> =>
  requireWorld().reorderSeriesElements(seriesId, orderedIds);

// '[v10] Копирование карточек (решение №30)': элементы мира книга↔цикл.
export const copyWorldElementToSeries = (elementId: number): Promise<WorldElementView> =>
  requireWorld().copyElementToSeries(elementId);

export const copySeriesWorldElementToBook = (
  elementId: number,
  bookId: number
): Promise<WorldElementView> => requireWorld().copySeriesElementToBook(elementId, bookId);

function requireCharacters(): CharactersApi {
  if (!api) throw new Error('Персонажи недоступны: приложение запущено вне Electron');
  return api.characters;
}

export const listCharacters = (bookId: number): Promise<CharacterView[]> =>
  requireCharacters().list(bookId);

export const createCharacter = (bookId: number, name?: string): Promise<CharacterView> =>
  requireCharacters().create(bookId, name);

export const updateCharacter = (
  id: number,
  data: { name?: string; role?: string; bio?: string }
): Promise<CharacterView> => requireCharacters().update(id, data);

export const deleteCharacter = (id: number): Promise<void> => requireCharacters().remove(id);

export const pickCharacterPortrait = (
  characterId: number
): Promise<{ imageId: number; dataUrl: string } | null> => requireCharacters().pickPortrait(characterId);

export const removeCharacterPortrait = (characterId: number): Promise<CharacterView> =>
  requireCharacters().removePortrait(characterId);

export const listCharacterAttributes = (characterId: number): Promise<AttributeView[]> =>
  requireCharacters().listAttributes(characterId);

export const createCharacterAttribute = (
  characterId: number,
  title?: string
): Promise<AttributeView> => requireCharacters().createAttribute(characterId, title);

export const updateCharacterAttribute = (
  id: number,
  data: { title?: string; body?: string; enabled?: boolean; is_draft?: boolean }
): Promise<AttributeView> => requireCharacters().updateAttribute(id, data);

export const deleteCharacterAttribute = (id: number): Promise<void> =>
  requireCharacters().deleteAttribute(id);

export const listBookRelationships = (bookId: number): Promise<RelationshipView[]> =>
  requireCharacters().listRelationships(bookId);

export const listCharacterRelationships = (characterId: number): Promise<CharacterRelationshipView[]> =>
  requireCharacters().relationshipsOf(characterId);

export const createRelationship = (data: {
  bookId?: number;
  seriesId?: number;
  fromId: number;
  toId: number;
  color?: string;
  type?: string;
  label?: string;
}): Promise<RelationshipView> => requireCharacters().createRelationship(data);

export const deleteRelationship = (id: number): Promise<void> =>
  requireCharacters().deleteRelationship(id);

// '[v9] Серийная база знаний': персонажи и связи серии.
export const listSeriesCharacters = (seriesId: number): Promise<CharacterView[]> =>
  requireCharacters().listSeries(seriesId);

export const createSeriesCharacter = (seriesId: number, name?: string): Promise<CharacterView> =>
  requireCharacters().createSeries(seriesId, name);

/** '[v9]' Персонажи книги + персонажи её серии (книжные первыми). */
export const listCharactersForBook = (bookId: number): Promise<CharacterView[]> =>
  requireCharacters().listForBook(bookId);

export const listSeriesRelationships = (seriesId: number): Promise<RelationshipView[]> =>
  requireCharacters().listSeriesRelationships(seriesId);

// '[v10] Копирование карточек (решение №30)': персонажи книга↔цикл.
export const copyCharacterToSeries = (characterId: number): Promise<CharacterView> =>
  requireCharacters().copyToSeries(characterId);

export const copySeriesCharacterToBook = (
  characterId: number,
  bookId: number
): Promise<CharacterView> => requireCharacters().copySeriesToBook(characterId, bookId);

// --- WP16 фазы 3: голоса озвучки (ТЗ 5.3) ---

function requireVoices(): VoicesApi {
  if (!api) throw new Error('Голоса недоступны: приложение запущено вне Electron');
  return api.voices;
}

/** Голоса книги: её собственные + глобальные (свои первыми, затем глобальные). */
export const listVoices = (bookId: number): Promise<VoiceView[]> => requireVoices().list(bookId);

/** Новый голос. bookId=null — глобальный голос (виден всем книгам). */
export const createVoice = (data: {
  bookId?: number | null;
  name?: string;
  description?: string;
  source?: 'cloud' | 'local';
  isCustom?: boolean;
}): Promise<VoiceView> => requireVoices().create(data);

/** Частичное обновление голоса (название, описание, источник, область). */
export const updateVoice = (
  id: number,
  patch: {
    name?: string;
    description?: string;
    source?: 'cloud' | 'local';
    bookId?: number | null;
  }
): Promise<VoiceView> => requireVoices().update(id, patch);

/** Удаление голоса: назначенные персонажи теряют голос (SET NULL), не удаляясь. */
export const deleteVoice = (id: number): Promise<{ deleted: boolean; id: number }> =>
  requireVoices().remove(id);

/** Маппинг «персонаж → голос». voiceId=null — снять голос. */
export const setCharacterVoice = (
  characterId: number,
  voiceId: number | null
): Promise<{ id: number; voice_id: number | null }> => requireVoices().setCharacter(characterId, voiceId);

// --- WP17 фазы 3: мастер подготовки озвучки (ТЗ 5.3) ---

/** Персонаж книги в шаге 1 мастера озвучки (с голосом, если назначен). */
export interface NarrationCharacter {
  id: number;
  name: string;
  role: string;
  voice_id: number | null;
  voice_name: string;
}

/** Черновик нарезки главы — сводка для списка глав. */
export interface NarrationDraftSummary {
  createdAt: string;
  appliedAt: string | null;
  segment_count: number;
  warnings: number;
}

/** Глава в состоянии мастера озвучки. */
export interface NarrationChapter {
  id: number;
  title: string;
  act_name: string;
  scene_count: number;
  char_count: number;
  segment_count: number;
  draft: NarrationDraftSummary | null;
}

/** Сегмент черновика нарезки (предпросмотр шага 2). */
export interface NarrationDraftSegment {
  kind: 'narration' | 'dialogue';
  text: string;
  /** Имя говорящего как его распознала модель (null — не определён). */
  character: string | null;
  characterId: number | null;
  voiceId: number | null;
  voiceName: string;
}

/** Полный черновик нарезки главы (meta narration.draft.*). */
export interface NarrationDraft {
  createdAt: string;
  appliedAt: string | null;
  sourceChars: number;
  chunks: number;
  segments: NarrationDraftSegment[];
  warnings: string[];
}

/** Запись журнала шагов мастера озвучки. */
export interface NarrationJournalEntry {
  at: string;
  text: string;
  level: 'info' | 'warn' | 'error';
}

/** Группа сегментов под один запрос TTS (шаг 3). */
export interface NarrationGroup {
  index: number;
  chapterId: number;
  chapterTitle: string;
  segmentIds: number[];
  chars: number;
  /** Сегмент длиннее лимита — вынесен в отдельную группу. */
  oversized: boolean;
}

export interface NarrationGroupsView {
  createdAt: string;
  limit: number;
  groups: NarrationGroup[];
  warnings: string[];
}

export interface NarrationLimits {
  groupDefault: number;
  groupMin: number;
  groupMax: number;
  chunkMax: number;
}

/** Состояние мастера озвучки для вкладки «Озвучка». */
export interface NarrationState {
  characters: NarrationCharacter[];
  selectedCharacterIds: number[];
  chapters: NarrationChapter[];
  journal: NarrationJournalEntry[];
  groups: NarrationGroupsView | null;
  limits: NarrationLimits;
}

/** Событие прогресса нарезки (narration:progress). */
export interface NarrationProgressEvent {
  requestId: string;
  bookId: number;
  chapterId: number;
  phase: 'chunk';
  current: number;
  total: number;
  message: string;
}

/** Событие готовности нарезки (narration:tagged) — черновик, не запись в книгу. */
export interface NarrationTaggedEvent {
  requestId: string;
  bookId: number;
  chapterId: number;
  segments: NarrationDraftSegment[];
  warnings: string[];
}

/** Событие ошибки/остановки нарезки (narration:error). */
export interface NarrationErrorEvent {
  requestId: string;
  bookId: number;
  chapterId: number;
  error: string;
  stopped?: boolean;
}

interface NarrationApi {
  state: (bookId: number) => Promise<NarrationState>;
  getDraft: (bookId: number, chapterId: number) => Promise<NarrationDraft | null>;
  setCharacters: (bookId: number, ids: number[]) => Promise<{ count: number; ids: number[] }>;
  tag: (bookId: number, chapterId: number) => Promise<{ requestId: string; started: boolean }>;
  stopTag: (requestId: string) => Promise<{ stopped: boolean }>;
  applyTags: (
    bookId: number,
    chapterId: number,
    ids?: number[]
  ) => Promise<{ applied: number; replaced: number }>;
  clearSegments: (bookId: number, chapterId: number) => Promise<{ deleted: number }>;
  buildGroups: (
    bookId: number,
    chapterIds?: number[],
    limit?: number
  ) => Promise<{ limit: number; groups: NarrationGroup[]; warnings: string[] }>;
  onProgress: (callback: (payload: NarrationProgressEvent) => void) => () => void;
  onTagged: (callback: (payload: NarrationTaggedEvent) => void) => () => void;
  onError: (callback: (payload: NarrationErrorEvent) => void) => () => void;
}

function requireNarration(): NarrationApi {
  if (!api) throw new Error('Мастер озвучки недоступен: приложение запущено вне Electron');
  return api.narration;
}

/** Состояние мастера: персонажи, главы с черновиками, журнал, группы. */
export const getNarrationState = (bookId: number): Promise<NarrationState> =>
  requireNarration().state(bookId);

/** Полный черновик нарезки главы (сегменты + предупреждения) или null. */
export const getNarrationDraft = (bookId: number, chapterId: number): Promise<NarrationDraft | null> =>
  requireNarration().getDraft(bookId, chapterId);

/** Шаг 1: сохранить выбор персонажей для озвучки (пустой список — все персонажи). */
export const setNarrationCharacters = (
  bookId: number,
  ids: number[]
): Promise<{ count: number; ids: number[] }> => requireNarration().setCharacters(bookId, ids);

/** Шаг 2: запустить ИИ-нарезку главы (результат — событие onNarrationTagged). */
export const startNarrationTagging = (
  bookId: number,
  chapterId: number
): Promise<{ requestId: string; started: boolean }> => requireNarration().tag(bookId, chapterId);

/** Остановка активной нарезки по requestId. */
export const stopNarrationTagging = (requestId: string): Promise<{ stopped: boolean }> =>
  requireNarration().stopTag(requestId);

/** Запись черновика в audio_segment главы (после подтверждения автора; ids — индексы). */
export const applyNarrationTags = (
  bookId: number,
  chapterId: number,
  ids?: number[]
): Promise<{ applied: number; replaced: number }> => requireNarration().applyTags(bookId, chapterId, ids);

/** Удаление всех сегментов главы (пересмотр нарезки). */
export const clearNarrationSegments = (
  bookId: number,
  chapterId: number
): Promise<{ deleted: number }> => requireNarration().clearSegments(bookId, chapterId);

/** Шаг 3: группировка сегментов под лимит символов на запрос TTS. */
export const buildNarrationGroups = (
  bookId: number,
  chapterIds?: number[],
  limit?: number
): Promise<{ limit: number; groups: NarrationGroup[]; warnings: string[] }> =>
  requireNarration().buildGroups(bookId, chapterIds, limit);

export const onNarrationProgress = (
  callback: (payload: NarrationProgressEvent) => void
): (() => void) | undefined => api?.narration.onProgress(callback);

export const onNarrationTagged = (
  callback: (payload: NarrationTaggedEvent) => void
): (() => void) | undefined => api?.narration.onTagged(callback);

export const onNarrationError = (
  callback: (payload: NarrationErrorEvent) => void
): (() => void) | undefined => api?.narration.onError(callback);

// --- WP5: ИИ-чат + RAG (ТЗ 5.1.10, 4.3) ---

export type AiProvider = 'openrouter' | 'ollama' | 'mixed' | 'openai';
export type AiReasoningLevel = 'low' | 'medium' | 'high';
export type AiPriceTier = 'budget' | 'standard' | 'premium';
/** Провайдеры, для которых можно загрузить список моделей (WP9: + локальный сервер). */
export type AiModelsProvider = 'openrouter' | 'ollama' | 'openai';
/** Опции запроса списка моделей/проверки (WP9): черновик адреса из поля UI. */
export interface AiProviderOpts {
  baseUrl?: string;
}

/** Настройки ИИ (таблица model_config, строка id=1). */
export interface AiSettingsConfig {
  text_model: string;
  image_model: string | null;
  /** WP15: модель озвучки (model_config.tts_model). */
  tts_model: string | null;
  /** WP15: адрес источника облачного TTS (null — значение по умолчанию RouterAI). */
  tts_base_url: string | null;
  router_model: string | null;
  context_model: string | null;
  fallback_model: string | null;
  reasoning_level: AiReasoningLevel;
  /**
   * WP-AB (A/B-тест ризонинга, 21.12.2026): уровень ризонинга анализа импорта
   * (шаг 2: map → слияние/reduce → проверка полноты). Хранится в meta
   * (вне model_config), по умолчанию 'low'. Значение 'off' исключено решением
   * по итогам A/B-теста: полное отключение ризонинга роняло надёжность разбора.
   */
  import_reasoning_level: AiReasoningLevel;
  provider: AiProvider;
  /** Адрес локального OpenAI-совместимого сервера или свой адрес Ollama (WP9). */
  local_base_url: string | null;
  /**
   * Адрес облачного провайдера (OpenRouter-совместимый роутер/прокси/зеркало).
   * Хранится в meta (вне model_config); null — по умолчанию
   * https://openrouter.ai/api/v1. (21.12.2026)
   */
  cloud_base_url: string | null;
  price_tier: AiPriceTier;
  /**
   * WP-A (план импорта больших книг): разрешение облачных провайдеров.
   * Хранится в meta (по умолчанию — false, local-first). Пока false,
   * OpenRouter исключается из цепочек выбора провайдеров.
   */
  allow_cloud: boolean;
  /**
   * Локальная генерация изображений (22.12.2026, бэклог §11 п.3): источник
   * 'cloud' (OpenRouter/совместимый API) | 'local' (ComfyUI). Хранится в meta.
   */
  image_source: 'cloud' | 'local';
  /** Адрес сервера ComfyUI (meta; null — http://127.0.0.1:8188). */
  image_local_url: string | null;
  /** Число шагов локальной генерации (meta; по умолчанию 4 — FLUX.1-schnell). */
  image_local_steps: number;
  /** Переопределение GGUF-модели (имя файла; null — автоопределение). */
  image_local_model: string | null;
}

/** Результат ai:settings-get: настройки + состояние шифрования и ключа. */
export interface AiSettingsView {
  config: AiSettingsConfig;
  encryptionAvailable: boolean;
  hasOpenRouterKey: boolean;
  /** WP9: ключ локального OpenAI-совместимого сервера ('openai') задан. */
  hasLocalKey: boolean;
}

/** Результат ai:check-provider. */
export type ProviderCheckResult =
  | { ok: true; version?: string | null; label?: string | null; usage?: unknown; models?: number | null; note?: string }
  | { ok: false; error: string };

// --- WP15: облачный TTS -----------------------------------------------------

/** Speech-модель провайдера (output_modalities содержит 'speech'). */
export interface TtsModelInfo {
  id: string;
  name: string;
  inputModalities: string[] | null;
  outputModalities: string[] | null;
  pricing: Record<string, unknown> | null;
}

/** Результат tts:sample — synthesized-аудио (формат + байты). */
export interface TtsSampleResult {
  format: string;
  data: Uint8Array;
  model: string;
  voice: string;
  bytes: number;
  inputChars: number;
}

/** Результат tts:settings — настройки источника + наличие ключа. */
export interface TtsSettingsView {
  tts_model: string | null;
  tts_base_url: string | null;
  /** Адрес, который реально будет использоваться (после цепочки приоритетов). */
  effective_base_url: string;
  has_key: boolean;
}

/** Параметры запроса пробного отрывка. */
export interface TtsSampleRequest {
  voice: string;
  input: string;
  /** wav|pcm|mp3|flac|ogg|opus; по умолчанию wav. */
  format?: string;
  /** 0.25..4.0; по умолчанию 1.0. */
  speed?: number;
  /** Переопределение модели (по умолчанию model_config.tts_model). */
  model?: string;
}

/** Мост облачного TTS (tts:* каналы). */
export interface TtsApi {
  listModels: (opts?: { apiKey?: string; baseUrl?: string }) => Promise<TtsModelInfo[]>;
  setModel: (modelId: string | null) => Promise<AiSettingsConfig>;
  settings: () => Promise<TtsSettingsView>;
  setSettings: (patch: { tts_base_url?: string | null }) => Promise<TtsSettingsView>;
  saveKey: (value: string) => Promise<TtsSettingsView>;
  sample: (req: TtsSampleRequest) => Promise<TtsSampleResult>;
}

export interface ChatView {
  id: number;
  title: string;
  memoryMessages: number;
  createdAt: string;
  messageCount: number;
  lastMessageId: number | null;
}

export interface ChatMention {
  type: 'scene' | 'character';
  id: number;
}

export interface ChatMessageView {
  id: number;
  chatId: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
  mentions: ChatMention[];
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cost: number | null;
  createdAt: string;
}

export interface RagStatusView {
  available: boolean;
  error: string | null;
  dim: number | null;
  model: string | null;
  scenes: number;
  chunks: number;
}

export interface AiUsageSummary {
  requests: number;
  ok_count: number;
  prompt_tokens: number;
  completion_tokens: number;
  byProvider: { provider: string; requests: number; tokens: number }[];
}

/** Payload запроса ai:send. */
export interface AiSendRequest {
  bookId: number;
  chatId: number;
  text: string;
  mentions?: ChatMention[];
}

/** События стриминга (ai:chunk / ai:done / ai:error). */
export interface AiChunkEvent {
  chatId: number;
  delta: string;
}

export interface AiDoneEvent {
  chatId: number;
  message?: ChatMessageView;
  aborted?: boolean;
  context?: { estimatedTokens?: number | null; ragUsed?: boolean };
}

export interface AiErrorEvent {
  chatId: number;
  error: string;
}

interface AiApi {
  getSettings: () => Promise<AiSettingsView>;
  saveSettings: (data: Partial<AiSettingsConfig>) => Promise<AiSettingsConfig>;
  setKey: (provider: string, key: string) => Promise<void>;
  // WP9: необязательный аргумент — какой ключ удалить (по умолчанию OpenRouter).
  deleteKey: (provider?: string) => Promise<void>;
  listModels: (provider: AiModelsProvider, opts?: AiProviderOpts) => Promise<string[]>;
  checkProvider: (provider: AiModelsProvider, opts?: AiProviderOpts) => Promise<ProviderCheckResult>;
  usage: (bookId: number) => Promise<AiUsageSummary>;
  // WP8 (ТЗ 5.1.13): журнал расхода — все книги и последние записи.
  usageAll: () => Promise<AiUsageAll>;
  usageRecent: (limit?: number) => Promise<AiUsageRecentRow[]>;
  listChats: (bookId: number) => Promise<ChatView[]>;
  createChat: (bookId: number) => Promise<ChatView>;
  renameChat: (id: number, title: string) => Promise<ChatView>;
  deleteChat: (id: number) => Promise<void>;
  clearHistory: (bookId: number) => Promise<{ deletedChats: number }>;
  listMessages: (chatId: number) => Promise<ChatMessageView[]>;
  setMemory: (chatId: number, n: number) => Promise<ChatView>;
  send: (data: AiSendRequest) => Promise<{ started: boolean; messageId: number }>;
  stop: (chatId: number) => Promise<{ stopped: boolean }>;
  onChunk: (callback: (payload: AiChunkEvent) => void) => () => void;
  onDone: (callback: (payload: AiDoneEvent) => void) => () => void;
  onError: (callback: (payload: AiErrorEvent) => void) => () => void;
  insertIntoScene: (sceneId: number, text: string) => Promise<SceneView>;
  ragStatus: () => Promise<RagStatusView>;
  ragReindex: (bookId: number) => Promise<{ indexed: number; skipped: number; chunks: number }>;
}

function requireAi(): AiApi {
  if (!api) throw new Error('ИИ недоступен: приложение запущено вне Electron');
  return api.ai;
}

export const getAiSettings = (): Promise<AiSettingsView | null> =>
  api ? api.ai.getSettings() : Promise.resolve(null);

export const saveAiSettings = (data: Partial<AiSettingsConfig>): Promise<AiSettingsConfig> =>
  requireAi().saveSettings(data);

export const setAiKey = (provider: string, key: string): Promise<void> =>
  requireAi().setKey(provider, key);

export const deleteAiKey = (provider?: string): Promise<void> => requireAi().deleteKey(provider);

export const listAiModels = (provider: AiModelsProvider, opts?: AiProviderOpts): Promise<string[]> =>
  requireAi().listModels(provider, opts);

export const checkAiProvider = (provider: AiModelsProvider, opts?: AiProviderOpts): Promise<ProviderCheckResult> =>
  requireAi().checkProvider(provider, opts);

export const getAiUsage = (bookId: number): Promise<AiUsageSummary | null> =>
  api ? api.ai.usage(bookId) : Promise.resolve(null);

export const listChats = (bookId: number): Promise<ChatView[]> => requireAi().listChats(bookId);

export const createChat = (bookId: number): Promise<ChatView> => requireAi().createChat(bookId);

export const renameChat = (id: number, title: string): Promise<ChatView> =>
  requireAi().renameChat(id, title);

export const deleteChat = (id: number): Promise<void> => requireAi().deleteChat(id);

export const clearBookHistory = (bookId: number): Promise<{ deletedChats: number }> =>
  requireAi().clearHistory(bookId);

export const listChatMessages = (chatId: number): Promise<ChatMessageView[]> =>
  requireAi().listMessages(chatId);

export const setChatMemory = (chatId: number, n: number): Promise<ChatView> =>
  requireAi().setMemory(chatId, n);

export const sendChatMessage = (data: AiSendRequest): Promise<{ started: boolean; messageId: number }> =>
  requireAi().send(data);

export const stopChatStream = (chatId: number): Promise<{ stopped: boolean }> =>
  requireAi().stop(chatId);

export const onAiChunk = (callback: (payload: AiChunkEvent) => void): (() => void) | undefined =>
  api?.ai.onChunk(callback);

export const onAiDone = (callback: (payload: AiDoneEvent) => void): (() => void) | undefined =>
  api?.ai.onDone(callback);

export const onAiError = (callback: (payload: AiErrorEvent) => void): (() => void) | undefined =>
  api?.ai.onError(callback);

export const insertTextIntoScene = (sceneId: number, text: string): Promise<SceneView> =>
  requireAi().insertIntoScene(sceneId, text);

export const getRagStatus = (): Promise<RagStatusView | null> =>
  api ? api.ai.ragStatus() : Promise.resolve(null);

export const ragReindex = (bookId: number): Promise<{ indexed: number; skipped: number; chunks: number }> =>
  requireAi().ragReindex(bookId);

// --- WP6: библиотека стилей и генерация сцены (ТЗ 5.1.6, 5.1.7) ---

export interface StyleView {
  id: number;
  book_id: number;
  name: string;
  prompt_body: string;
  source_sample_id: number | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

interface StylesApi {
  list: (bookId: number) => Promise<StyleView[]>;
  create: (bookId: number, name?: string, opts?: { promptBody?: string; sourceSampleId?: number }) => Promise<StyleView>;
  update: (id: number, data: { name?: string; promptBody?: string }) => Promise<StyleView>;
  remove: (id: number) => Promise<void>;
  reorder: (bookId: number, orderedIds: number[]) => Promise<StyleView[]>;
}

/** Сцена-референс в панели генерации. */
export interface SceneRefView {
  id: number;
  title: string;
  chapter_title: string;
  excerpt: string;
}

/** Предпросмотр контекста генерации («Определить контекст»). */
export interface GenContextPreview {
  bookId: number;
  scene: { id: number; title: string; synopsis: string };
  chapter: { id: number; title: string } | null;
  references: SceneRefView[];
  characters: CharacterView[];
  context: { sections: { name: string; chars: number }[]; estimatedTokens: number };
}

export interface GenStartRequest {
  sceneId: number;
  referenceSceneIds?: number[];
  characterIds?: number[];
  styleId?: number | null;
  humanize?: boolean;
  comment?: string;
}

export interface GenChunkEvent {
  requestId: string;
  delta: string;
}

export interface GenPhaseEvent {
  requestId: string;
  phase: 'generate' | 'humanize';
}

export interface GenDoneEvent {
  requestId: string;
  kind: 'scene_generation' | 'style_analysis';
  sceneId?: number;
  styleId?: number;
  text: string;
  saved?: boolean;
  stopped?: boolean;
}

export interface GenErrorEvent {
  requestId: string;
  error: string;
}

interface GenApi {
  start: (req: GenStartRequest) => Promise<{ requestId: string; started: boolean }>;
  stop: (requestId: string) => Promise<{ stopped: boolean }>;
  contextPreview: (sceneId: number) => Promise<GenContextPreview>;
  listRefs: (sceneId: number) => Promise<SceneRefView[]>;
  setRefs: (sceneId: number, ids: number[]) => Promise<SceneRefView[]>;
  listChars: (sceneId: number) => Promise<{ id: number; name: string }[]>;
  setChars: (sceneId: number, ids: number[]) => Promise<{ id: number; name: string }[]>;
  analyzeStyle: (req: { bookId: number; text: string; name?: string }) => Promise<{ requestId: string; started: boolean }>;
  onChunk: (callback: (payload: GenChunkEvent) => void) => () => void;
  onPhase: (callback: (payload: GenPhaseEvent) => void) => () => void;
  onDone: (callback: (payload: GenDoneEvent) => void) => () => void;
  onError: (callback: (payload: GenErrorEvent) => void) => () => void;
}

function requireStyles(): StylesApi {
  if (!api) throw new Error('Стили недоступны: приложение запущено вне Electron');
  return api.styles;
}

function requireGen(): GenApi {
  if (!api) throw new Error('Генерация недоступна: приложение запущено вне Electron');
  return api.gen;
}

export const listStyles = (bookId: number): Promise<StyleView[]> => requireStyles().list(bookId);

export const createStyle = (
  bookId: number,
  name?: string,
  opts?: { promptBody?: string; sourceSampleId?: number }
): Promise<StyleView> => requireStyles().create(bookId, name, opts);

export const updateStyle = (id: number, data: { name?: string; promptBody?: string }): Promise<StyleView> =>
  requireStyles().update(id, data);

export const deleteStyle = (id: number): Promise<void> => requireStyles().remove(id);

export const reorderStyles = (bookId: number, orderedIds: number[]): Promise<StyleView[]> =>
  requireStyles().reorder(bookId, orderedIds);

export const startGeneration = (req: GenStartRequest): Promise<{ requestId: string; started: boolean }> =>
  requireGen().start(req);

export const stopGeneration = (requestId: string): Promise<{ stopped: boolean }> =>
  requireGen().stop(requestId);

export const getGenContextPreview = (sceneId: number): Promise<GenContextPreview> =>
  requireGen().contextPreview(sceneId);

export const listSceneRefs = (sceneId: number): Promise<SceneRefView[]> => requireGen().listRefs(sceneId);

export const setSceneRefs = (sceneId: number, ids: number[]): Promise<SceneRefView[]> =>
  requireGen().setRefs(sceneId, ids);

export const listSceneChars = (sceneId: number): Promise<{ id: number; name: string }[]> =>
  requireGen().listChars(sceneId);

export const setSceneChars = (sceneId: number, ids: number[]): Promise<{ id: number; name: string }[]> =>
  requireGen().setChars(sceneId, ids);

export const startStyleAnalysis = (req: { bookId: number; text: string; name?: string }): Promise<{
  requestId: string;
  started: boolean;
}> => requireGen().analyzeStyle(req);

export const onGenChunk = (callback: (payload: GenChunkEvent) => void): (() => void) | undefined =>
  api?.gen.onChunk(callback);

export const onGenPhase = (callback: (payload: GenPhaseEvent) => void): (() => void) | undefined =>
  api?.gen.onPhase(callback);

export const onGenDone = (callback: (payload: GenDoneEvent) => void): (() => void) | undefined =>
  api?.gen.onDone(callback);

export const onGenError = (callback: (payload: GenErrorEvent) => void): (() => void) | undefined =>
  api?.gen.onError(callback);

// --- WP7 (ТЗ 5.1.14): управление ИИ-промптами -------------------------------------

export interface PromptTemplateView {
  key: string;
  title: string;
  group: string;
  description: string;
  /** Допустимые плейсхолдеры шаблона, напр. ['текст']. */
  placeholders: string[];
  /** Обязательные плейсхолдеры (при удалении из шаблона значение всё равно добавляется). */
  required: string[];
  /** Текущий текст промпта (переопределение пользователя либо образец). */
  body: string;
  /** Образец по умолчанию. */
  defaults: string;
  /** Отличается ли текущий текст от образца. */
  changed: boolean;
}

interface PromptsApi {
  list: () => Promise<PromptTemplateView[]>;
  save: (key: string, body: string) => Promise<{ key: string; body: string; changed: boolean }>;
  reset: (key: string) => Promise<{ key: string; body: string; changed: boolean }>;
}

function requirePrompts(): PromptsApi {
  if (!api) throw new Error('Промпты недоступны: приложение запущено вне Electron');
  return api.prompts;
}

export const listPrompts = (): Promise<PromptTemplateView[]> => requirePrompts().list();

export const savePrompt = (key: string, body: string): Promise<{ key: string; body: string; changed: boolean }> =>
  requirePrompts().save(key, body);

export const resetPrompt = (key: string): Promise<{ key: string; body: string; changed: boolean }> =>
  requirePrompts().reset(key);

// --- WP7 (ТЗ 5.1.9): ум-редактирование выделенного фрагмента ------------------------

export type SmartEditOp = 'rewrite' | 'shorten' | 'continue' | 'improve' | 'check';

export const SMART_EDIT_OPS: { id: SmartEditOp; label: string }[] = [
  { id: 'rewrite', label: 'Переписать' },
  { id: 'shorten', label: 'Сократить' },
  { id: 'continue', label: 'Продолжить' },
  { id: 'improve', label: 'Улучшить' },
  { id: 'check', label: 'Проверить' }
];

export interface SmartChunkEvent {
  requestId: string;
  delta: string;
}

export interface SmartDoneEvent {
  requestId: string;
  op: SmartEditOp;
  text: string;
  stopped?: boolean;
}

export interface SmartErrorEvent {
  requestId: string;
  error: string;
}

interface SmartApi {
  start: (req: { sceneId: number; op: SmartEditOp; text: string }) => Promise<{ requestId: string; started: boolean }>;
  stop: (requestId: string) => Promise<{ stopped: boolean }>;
  onChunk: (callback: (payload: SmartChunkEvent) => void) => () => void;
  onDone: (callback: (payload: SmartDoneEvent) => void) => () => void;
  onError: (callback: (payload: SmartErrorEvent) => void) => () => void;
}

function requireSmart(): SmartApi {
  if (!api) throw new Error('AI-редактирование недоступно: приложение запущено вне Electron');
  return api.smart;
}

export const startSmartEdit = (req: {
  sceneId: number;
  op: SmartEditOp;
  text: string;
}): Promise<{ requestId: string; started: boolean }> => requireSmart().start(req);

export const stopSmartEdit = (requestId: string): Promise<{ stopped: boolean }> =>
  requireSmart().stop(requestId);

export const onSmartChunk = (callback: (payload: SmartChunkEvent) => void): (() => void) | undefined =>
  api?.smart.onChunk(callback);

export const onSmartDone = (callback: (payload: SmartDoneEvent) => void): (() => void) | undefined =>
  api?.smart.onDone(callback);

export const onSmartError = (callback: (payload: SmartErrorEvent) => void): (() => void) | undefined =>
  api?.smart.onError(callback);

// --- WP10 (план фазы 2 §3): синхронизация текста сцены с базой знаний -----------------

export type SyncGroup = 'characters' | 'attributes' | 'relations' | 'plotlines' | 'keyPoints';

/** Одно предложение синхронизации (поля — по group; см. ai/sync.js). */
export interface SyncProposal {
  id: string;
  group: SyncGroup;
  op: 'create' | 'update';
  // characters
  name?: string;
  targetId?: number;
  role?: string;
  bio?: string;
  // attributes
  character?: string;
  characterId?: number | null;
  characterNew?: boolean;
  title?: string;
  body?: string;
  // relations
  fromName?: string;
  toName?: string;
  fromId?: number | null;
  toId?: number | null;
  color?: string;
  type?: string;
  label?: string;
  // plotlines
  description?: string;
  // keyPoints
  chapter?: string;
  chapterId?: number;
}

export interface SyncProposalEvent {
  requestId: string;
  sceneId: number;
  proposals: SyncProposal[];
  warnings: string[];
}

export interface SyncDoneEvent {
  requestId: string;
  applied: number;
  skipped: { id: string; reason: string }[];
}

export interface SyncErrorEvent {
  requestId: string;
  error: string;
  stopped?: boolean;
}

interface SyncApi {
  start: (sceneId: number) => Promise<{ requestId: string; started: boolean }>;
  stop: (requestId: string) => Promise<{ stopped: boolean }>;
  apply: (
    requestId: string,
    ids: string[]
  ) => Promise<{ applied: number; skipped: { id: string; reason: string }[] }>;
  onProposal: (callback: (payload: SyncProposalEvent) => void) => () => void;
  onDone: (callback: (payload: SyncDoneEvent) => void) => () => void;
  onError: (callback: (payload: SyncErrorEvent) => void) => () => void;
}

function requireSync(): SyncApi {
  if (!api) throw new Error('Синхронизация недоступна: приложение запущено вне Electron');
  return api.sync;
}

export const startSceneSync = (sceneId: number): Promise<{ requestId: string; started: boolean }> =>
  requireSync().start(sceneId);

export const stopSceneSync = (requestId: string): Promise<{ stopped: boolean }> =>
  requireSync().stop(requestId);

export const applySceneSync = (
  requestId: string,
  ids: string[]
): Promise<{ applied: number; skipped: { id: string; reason: string }[] }> =>
  requireSync().apply(requestId, ids);

export const onSyncProposal = (callback: (payload: SyncProposalEvent) => void): (() => void) | undefined =>
  api?.sync.onProposal(callback);

export const onSyncDone = (callback: (payload: SyncDoneEvent) => void): (() => void) | undefined =>
  api?.sync.onDone(callback);

export const onSyncError = (callback: (payload: SyncErrorEvent) => void): (() => void) | undefined =>
  api?.sync.onError(callback);

// --- WP8 (ТЗ 5.1.13): журнал расхода ИИ ----------------------------------------------

export interface AiUsageAll {
  requests: number;
  ok_count: number;
  prompt_tokens: number;
  completion_tokens: number;
  byBook: { book_id: number; book_title: string; requests: number; tokens: number }[];
  bySubsystem: { subsystem: string; requests: number; tokens: number }[];
}

export interface AiUsageRecentRow {
  id: number;
  book_id: number | null;
  book_title: string;
  subsystem: string;
  provider: string;
  model: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  ok: number;
  created_at: string;
}

export const getAiUsageAll = (): Promise<AiUsageAll | null> =>
  api ? api.ai.usageAll() : Promise.resolve(null);

export const getAiUsageRecent = (limit?: number): Promise<AiUsageRecentRow[]> =>
  api ? api.ai.usageRecent(limit) : Promise.resolve([]);

// --- WP8 (ТЗ 5.1.13): настройки приложения --------------------------------------------

export type ThemeMode = 'light' | 'dark' | 'system';
export type MapView = 'list' | 'graph';

export interface AppSettingsView {
  theme: ThemeMode;
  language: string;
  map_view: MapView;
  /** 1 = сцены списком на карте истории, 0 = узлами графа. */
  map_scenes_as_list: 0 | 1;
  plotlines_per_page: number;
  workspace_behavior: string;
}

export type AppSettingsInput = Partial<Omit<AppSettingsView, 'map_scenes_as_list'>> & {
  map_scenes_as_list?: boolean | 0 | 1;
};

interface AppSettingsApi {
  get: () => Promise<AppSettingsView>;
  save: (data: AppSettingsInput) => Promise<AppSettingsView>;
}

function requireAppSettings(): AppSettingsApi {
  if (!api) throw new Error('Настройки недоступны: приложение запущено вне Electron');
  return api.appsettings;
}

export const getAppSettings = (): Promise<AppSettingsView | null> =>
  api ? api.appsettings.get() : Promise.resolve(null);

export const saveAppSettings = (data: AppSettingsInput): Promise<AppSettingsView> =>
  requireAppSettings().save(data);

// --- WP8 (ТЗ 5.1.13): бэкапы и восстановление -----------------------------------------

export interface BackupRow {
  id: number;
  path: string;
  kind: 'auto' | 'manual';
  size_bytes: number;
  created_at: string;
  /** Файл ещё существует на диске (есть только в списке; false — удалён вручную). */
  exists?: boolean;
}

export interface BackupStatus {
  userDataDir: string;
  dbPath: string;
  dbSizeBytes: number;
  assetsSizeBytes: number;
  backupsDir: string;
  backups: BackupRow[];
  autoEnabled: boolean;
  intervalDays: number;
  keep: number;
  lastBackup: BackupRow | null;
  /** ISO-строка, «при следующем запуске» или null (автобэкап выключен). */
  nextAutoDue: string | null;
  /** Есть ли отложенное восстановление (применится при следующем запуске). */
  pendingRestore: boolean;
}

export interface BackupAutoSettings {
  enabled?: boolean;
  intervalDays?: number;
  keep?: number;
}

interface BackupsApi {
  create: (kind?: 'auto' | 'manual') => Promise<BackupRow>;
  list: () => Promise<BackupRow[]>;
  delete: (id: number) => Promise<{ deleted: number }>;
  restore: (id: number) => Promise<{ restartRequired: boolean; backupId: number }>;
  status: () => Promise<BackupStatus>;
  setAuto: (data: Partial<BackupAutoSettings>) => Promise<BackupAutoSettings>;
  openFolder: () => Promise<string>;
}

function requireBackups(): BackupsApi {
  if (!api) throw new Error('Бэкапы недоступны: приложение запущено вне Electron');
  return api.backups;
}

export const createBackup = (kind?: 'auto' | 'manual'): Promise<BackupRow> =>
  requireBackups().create(kind);

export const listBackups = (): Promise<BackupRow[] | null> =>
  api ? api.backups.list() : Promise.resolve(null);

export const deleteBackup = (id: number): Promise<{ deleted: number }> =>
  requireBackups().delete(id);

export const restoreBackup = (id: number): Promise<{ restartRequired: boolean; backupId: number }> =>
  requireBackups().restore(id);

export const getBackupStatus = (): Promise<BackupStatus | null> =>
  api ? api.backups.status() : Promise.resolve(null);

export const setBackupAuto = (data: Partial<BackupAutoSettings>): Promise<BackupAutoSettings> =>
  requireBackups().setAuto(data);

export const openBackupsFolder = (): void => {
  void api?.backups.openFolder();
};

// --- WP8 (ТЗ 5.1.12): экспорт книги ----------------------------------------------------

export type ExportFormat = 'txt' | 'md' | 'fb2' | 'epub';
export type ExportScope = 'book' | 'chapter' | 'scene';

export interface ExportRequest {
  bookId: number;
  format: ExportFormat;
  scope?: ExportScope;
  chapterId?: number | null;
  sceneId?: number | null;
  /** Готовый путь сохранения; если не задан — диалог выбора в главном процессе. */
  targetPath?: string | null;
}

export interface ExportResult {
  saved: boolean;
  /** Пользователь отменил диалог сохранения. */
  cancelled?: boolean;
  path?: string;
  bytes?: number;
  format?: ExportFormat;
  mime?: string;
}

export const EXPORT_FORMATS: { id: ExportFormat; label: string; ext: string }[] = [
  { id: 'txt', label: 'Текст (TXT)', ext: 'txt' },
  { id: 'md', label: 'Markdown (MD)', ext: 'md' },
  { id: 'fb2', label: 'FB2 (FB2)', ext: 'fb2' },
  { id: 'epub', label: 'EPUB (книга)', ext: 'epub' }
];

export const exportBook = (req: ExportRequest): Promise<ExportResult> => {
  if (!api) return Promise.reject(new Error('Экспорт недоступен: приложение запущено вне Electron'));
  return api.exportBook(req);
};

// --- WP8 (ТЗ 5.1.12): копия книги ------------------------------------------------------

export const copyBook = (bookId: number): Promise<BookView> => {
  if (!api) throw new Error('Копирование книги недоступно: приложение запущено вне Electron');
  return api.copyBook(bookId);
};

// --- WP11 (план фазы 2 §3, ТЗ 5.2/7.3): мастер импорта книги ----------------------------

export type ImportJobStatus = 'pending' | 'running' | 'done' | 'error';

/** Одна запись журнала импорта (таблица import_job): шаг, путь, статус. */
export interface ImportJobRow {
  id: number;
  book_id: number;
  step: number;
  source_path: string | null;
  status: ImportJobStatus;
  created_at: string;
}

/** Сведения об импортированном тексте (meta import.info.*). */
export interface ImportInfo {
  sourcePath: string;
  encoding: string;
  chars: number;
  importedAt: string;
}

export interface ImportStructureCounts {
  plotlines: number;
  acts: number;
  chapters: number;
  scenes: number;
}

/** Краткая сводка черновика анализа для вкладки. */
export interface ImportDraftSummary {
  conceptFields: number;
  categories: number;
  elements: number;
  characters: number;
  plotlines: number;
}

/** Состояние мастера импорта для вкладки «Импорт». */
export interface ImportState {
  bookId: number;
  jobs: ImportJobRow[];
  hasText: boolean;
  chars: number;
  info: ImportInfo | null;
  hasDraft: boolean;
  draft: ImportDraftSummary | null;
  draftAppliedAt: string | null;
  /** Когда сцены последний раз создавались на шаге 4 (для индикатора готовности). */
  scenesAppliedAt: string | null;
  counts: ImportStructureCounts;
}

/** Концепция книги в черновике (8 полей, как в world.js). */
export interface ImportDraftConcept {
  genre?: string;
  audience?: string;
  logline?: string;
  theme?: string;
  mood?: string;
  setting?: string;
  protagonist?: string;
  conflict?: string;
}

export interface ImportDraftElement {
  title: string;
  body: string;
}

export interface ImportDraftCategory {
  name: string;
  elements: ImportDraftElement[];
}

export interface ImportDraftCharacter {
  name: string;
  role: string;
  bio: string;
}

export interface ImportDraftPlotline {
  name: string;
  description: string;
}

/** Черновик анализа (meta import.draft.*) — в книгу пишется только по решению автора. */
export interface ImportDraft {
  concept: ImportDraftConcept;
  categories: ImportDraftCategory[];
  characters: ImportDraftCharacter[];
  plotlines: ImportDraftPlotline[];
  createdAt?: string | null;
  appliedAt?: string | null;
}

/** Режим обновления существующих элементов при применении черновика (21.12.2026):
 * 'fill' — заполнить пустые поля и дописать новый текст (дефолт, авторские данные
 * не стираются); 'replace' — перезаписать непустыми значениями черновика. */
export type ImportDraftUpdateMode = 'fill' | 'replace';

/** '[v10] Решение №30': позаказный выбор позиции черновика.
 * write — записать в книгу; toSeries — в сквозные данные цикла (копия);
 * seriesMode — решение по совпавшей карточке цикла. */
export interface ImportDraftItemSelection {
  write?: boolean;
  toSeries?: boolean;
  seriesMode?: 'fill' | 'replace' | 'skip';
}

/** Выбор групп/позиций черновика для записи (чекбоксы предпросмотра).
 * Без items — старый групповой выбор (всё в книгу, в цикл ничего). */
export interface ImportDraftSelection {
  concept?: boolean;
  world?: boolean;
  characters?: boolean;
  plotlines?: boolean;
  updateMode?: ImportDraftUpdateMode;
  items?: {
    characters?: ImportDraftItemSelection[];
    /** Плоский список элементов по категориям черновика (тот же порядок). */
    elements?: ImportDraftItemSelection[];
    plotlines?: ImportDraftItemSelection[];
  };
}

/** '[v10]' Сопоставление позиции черновика с карточками книги и цикла. */
export interface ImportDraftMatch {
  name?: string;
  title?: string;
  inBook: boolean;
  inSeries: boolean;
}

export interface ImportDraftMatches {
  seriesId: number | null;
  characters: ImportDraftMatch[];
  elements: ImportDraftMatch[];
  plotlines: ImportDraftMatch[];
}

export interface ImportApplyResult {
  concept: number;
  categories: number;
  elements: number;
  characters: number;
  plotlines: number;
  /** Сколько уже существующих сущностей изменено (21.12.2026). */
  updated?: {
    concept: number;
    elements: number;
    characters: number;
    plotlines: number;
  };
  /** '[v10] Решение №30': сквозные данные цикла — создано/обновлено. */
  series?: {
    categories: number;
    characters: number;
    elements: number;
    plotlines: number;
    updated?: { characters: number; elements: number; plotlines: number };
  };
  skipped: string[];
}

/** Оценка расхода токенов анализа до старта (ТЗ 5.2). */
export interface ImportEstimate {
  chunks: number;
  chars: number;
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
}

/** WP-A: провайдер, выполняющий задачи ИИ (строка «Провайдер задачи»). */
export interface ImportTaskProviderInfo {
  ok: boolean;
  provider?: string;
  model?: string;
  allowCloud?: boolean;
  error?: string;
}

/** Опции запуска анализа шага 2 (WP-B/WP-D). */
export interface ImportAnalyzeOptions {
  /** Контроль полноты черновика по сырым результатам (включён для книг > 150 КЗ). */
  completeness?: boolean;
}

export interface ImportProgressEvent {
  bookId: number;
  step: number;
  phase: 'chunk' | 'reduce' | 'check' | 'chapter';
  current: number;
  total: number;
  /** WP-B: заголовок единицы анализа (главы) — для человекочитаемого прогресса. */
  unit?: string;
}

/** WP-D: отчёт контроля полноты черновика (сверка с сырыми результатами анализа). */
export interface ImportCompletenessReport {
  /** Сколько групп результатов анализа сверено с черновиком. */
  batches: number;
  characters: number;
  categories: number;
  elements: number;
  plotlines: number;
  conceptFields: number;
  /** Были ли найдены и записаны дополнения (иначе — пропусков нет). */
  supplemented: boolean;
}

export interface ImportDoneEvent {
  bookId: number;
  step: number;
  summary?: ImportDraftSummary;
  /** WP-D: отчёт проверки полноты (null, если проверка не выполнялась). */
  completeness?: ImportCompletenessReport | null;
}

export interface ImportErrorEvent {
  bookId: number;
  step: number;
  error: string;
  stopped?: boolean;
}

/** Глава в предпросмотре разбиения (шаг 3), с данными для ручной доводки. */
export interface ImportChapterPreview {
  index: number;
  title: string;
  text: string;
  chars: number;
  words: number;
  preview: string;
}

/** Сцена, предложенная ИИ на шаге 4. */
export interface ImportSceneProposal {
  title: string;
  synopsis: string;
  plotline: string;
  startText: string;
}

/** Предложение разбивки одной главы на сцены (шаг 4, предпросмотр). */
export interface ImportChapterProposal {
  chapterId: number;
  chapterTitle: string;
  scenes: ImportSceneProposal[];
}

export interface ImportProposeResult {
  proposals: ImportChapterProposal[];
  warnings: string[];
}

export interface ImportApplyChaptersResult {
  chapters: number;
  scenes: number;
  replaced: boolean;
  // Число сюжетных линий, сохранённых при применении структуры (фикс п.24).
  plotlines: number;
}

export interface ImportApplyScenesResult {
  chapters: number;
  scenes: number;
  warnings: string[];
}

export interface ImportPickResult {
  path?: string;
  cancelled?: boolean;
}

interface BookImportApi {
  pickFile: () => Promise<ImportPickResult>;
  importText: (
    bookId: number,
    filePath: string
  ) => Promise<{
    chars: number;
    encoding: string;
    sourcePath: string;
    chunks: number;
    // Отладка №5: пустая книга заполняется автоматически (главы по разметке).
    chaptersCreated: number;
    scenesCreated: number;
  }>;
  getState: (bookId: number) => Promise<ImportState>;
  estimate: (bookId: number) => Promise<ImportEstimate>;
  /** WP-A: провайдер, который будет выполнять задачи анализа (без запуска). */
  taskProvider: () => Promise<ImportTaskProviderInfo>;
  analyze: (bookId: number, opts?: ImportAnalyzeOptions) => Promise<{ started: boolean; chunks: number }>;
  cancel: (bookId: number) => Promise<{ stopped: boolean }>;
  getDraft: (bookId: number) => Promise<ImportDraft | null>;
  // '[v10] Копирование карточек (решение №30)'.
  draftMatches: (bookId: number) => Promise<ImportDraftMatches | null>;
  applyDraft: (bookId: number, selection: ImportDraftSelection) => Promise<ImportApplyResult>;
  splitChapters: (bookId: number) => Promise<ImportChapterPreview[]>;
  applyChapters: (
    bookId: number,
    chapters: { title: string; text: string }[],
    replace: boolean
  ) => Promise<ImportApplyChaptersResult>;
  proposeScenes: (bookId: number, chapterIds: number[]) => Promise<ImportProposeResult>;
  applyScenes: (
    bookId: number,
    proposals: ImportChapterProposal[]
  ) => Promise<ImportApplyScenesResult>;
  onProgress: (callback: (payload: ImportProgressEvent) => void) => () => void;
  onDone: (callback: (payload: ImportDoneEvent) => void) => () => void;
  onError: (callback: (payload: ImportErrorEvent) => void) => () => void;
}

function requireBookImport(): BookImportApi {
  if (!api) throw new Error('Импорт недоступен: приложение запущено вне Electron');
  return api.bookImport;
}

/** Выбор файла книги (диалог в главном процессе). */
export const pickImportFile = (): Promise<ImportPickResult> => requireBookImport().pickFile();

/** Шаг 1: импорт текста книги из файла (TXT/MD/DOCX).
 * Отладка №5: chaptersCreated/scenesCreated > 0, если книга была пустой и
 * заполнена автоматически (главы создаются по разметке текста файла). */
export const importBookText = (
  bookId: number,
  filePath: string
): Promise<{
  chars: number;
  encoding: string;
  sourcePath: string;
  chunks: number;
  chaptersCreated: number;
  scenesCreated: number;
}> => requireBookImport().importText(bookId, filePath);

export const getImportState = (bookId: number): Promise<ImportState> =>
  requireBookImport().getState(bookId);

export const estimateImportAnalysis = (bookId: number): Promise<ImportEstimate> =>
  requireBookImport().estimate(bookId);

/** WP-A: провайдер, который будет выполнять задачи анализа (без запуска). */
export const getImportTaskProvider = (): Promise<ImportTaskProviderInfo> =>
  requireBookImport().taskProvider();

/** Шаг 2: запуск ИИ-анализа (прогресс — через onImportProgress). */
export const startImportAnalysis = (
  bookId: number,
  opts?: ImportAnalyzeOptions
): Promise<{ started: boolean; chunks: number }> => requireBookImport().analyze(bookId, opts);

/** Остановка активной ИИ-операции импорта (шаг 2 или 4). */
export const cancelImportRun = (bookId: number): Promise<{ stopped: boolean }> =>
  requireBookImport().cancel(bookId);

export const getImportDraft = (bookId: number): Promise<ImportDraft | null> =>
  requireBookImport().getDraft(bookId);

/** '[v10] Решение №30': сопоставление позиций черновика с карточками книги и цикла. */
export const getImportDraftMatches = (bookId: number): Promise<ImportDraftMatches | null> =>
  requireBookImport().draftMatches(bookId);

/** Запись черновика в книгу — только выбранные группы, после подтверждения автора. */
export const applyImportDraft = (
  bookId: number,
  selection: ImportDraftSelection
): Promise<ImportApplyResult> => requireBookImport().applyDraft(bookId, selection);

/** Шаг 3: предпросмотр разбиения текста на главы (без записи в БД). */
export const splitImportChapters = (bookId: number): Promise<ImportChapterPreview[]> =>
  requireBookImport().splitChapters(bookId);

/** Шаг 3: запись глав в структуру книги (каждой главе — одна сцена). */
export const applyImportChapters = (
  bookId: number,
  chapters: { title: string; text: string }[],
  replace: boolean
): Promise<ImportApplyChaptersResult> => requireBookImport().applyChapters(bookId, chapters, replace);

/** Шаг 4: ИИ-разбивка выбранных глав на сцены (предложение, без записи в БД). */
export const proposeImportScenes = (
  bookId: number,
  chapterIds: number[]
): Promise<ImportProposeResult> => requireBookImport().proposeScenes(bookId, chapterIds);

/** Шаг 4: создание сцен внутри глав по подтверждённому предложению. */
export const applyImportScenes = (
  bookId: number,
  proposals: ImportChapterProposal[]
): Promise<ImportApplyScenesResult> => requireBookImport().applyScenes(bookId, proposals);

export const onImportProgress = (
  callback: (payload: ImportProgressEvent) => void
): (() => void) | undefined => api?.bookImport.onProgress(callback);

export const onImportDone = (callback: (payload: ImportDoneEvent) => void): (() => void) | undefined =>
  api?.bookImport.onDone(callback);

export const onImportError = (callback: (payload: ImportErrorEvent) => void): (() => void) | undefined =>
  api?.bookImport.onError(callback);

// --- WP12: арт-студия и модель изображений (план фаза 2 §3) ---

/** Стилевой пресет (14 вариантов; id 'none' — «Без стиля»). */
export interface ImageStylePreset {
  id: string;
  label: string;
}

/** Image-модель из списка провайдера (клиентская фильтрация по модальностям). */
export interface ImageModelInfo {
  id: string;
  name: string;
  inputModalities: string[] | null;
  outputModalities: string[] | null;
  pricing: Record<string, string | number | null> | null;
}

/** Ассет изображения книги (таблица image_asset + dataUrl для превью). */
export interface ImageAssetView {
  id: number;
  book_id: number;
  kind: 'portrait' | 'cover' | 'illustration';
  prompt: string;
  style: string | null;
  ratio: string | null;
  path: string;
  created_at: string;
  dataUrl: string | null;
}

/** Результат генерации изображения. */
export interface ImageGenerateResult {
  imageId: number;
  path: string;
  absPath: string;
  mediaType: string;
  dataUrl: string;
  usage: { promptTokens: number; completionTokens: number };
  raw: unknown;
  apiPath: 'A' | 'B';
  model: string;
  kind: string;
  ratio: string;
  style: string | null;
}

/** Запрос генерации из студии. */
export interface ImageGenerateRequest {
  bookId: number;
  sourceMode: 'custom' | 'scene';
  description?: string;
  sceneId?: number | null;
  improve?: boolean;
  ratio?: string;
  stylePreset?: string;
  kind?: 'cover' | 'portrait' | 'illustration';
  characterIds?: number[];
}

export interface ImageProgressEvent {
  requestId: string;
  phase: string;
  text: string;
}

export interface ImageDoneEvent {
  requestId: string;
  asset: ImageGenerateResult;
}

export interface ImageErrorEvent {
  requestId: string;
  error: string;
  stopped: boolean;
}

interface ImagesApi {
  listModels: (opts?: { provider?: string; apiKey?: string; baseUrl?: string }) => Promise<ImageModelInfo[]>;
  setModel: (modelId: string | null) => Promise<unknown>;
  presets: () => Promise<{
    presets: ImageStylePreset[];
    ratios: string[];
    imageModel: string | null;
    imageSource?: 'cloud' | 'local';
    imageLocalUrl?: string;
  }>;
  generate: (req: ImageGenerateRequest) => Promise<{ requestId: string; started: boolean }>;
  cancel: (requestId: string) => Promise<{ stopped: boolean }>;
  improve: (req: { description: string; bookId?: number | null }) => Promise<{ description: string }>;
  /** Локальная генерация (ComfyUI): проверка соединения + список моделей. */
  localCheck: (opts?: { baseUrl?: string }) => Promise<LocalImagesCheckResult>;
  onProgress: (callback: (payload: ImageProgressEvent) => void) => () => void;
  onDone: (callback: (payload: ImageDoneEvent) => void) => () => void;
  onError: (callback: (payload: ImageErrorEvent) => void) => () => void;
}

/** Результат проверки сервера ComfyUI (экран «Модели», секция локальной генерации). */
export interface LocalImagesCheckResult {
  baseUrl: string;
  ok: boolean;
  version: string | null;
  device: string | null;
  vramTotalMb: number | null;
  ggufInstalled: boolean;
  unets: string[];
  clips: string[];
  vaes: string[];
}

interface StudioApi {
  listAssets: (bookId: number, kind?: string | null) => Promise<ImageAssetView[]>;
  upload: (req: { bookId: number; kind?: string }) => Promise<{ id: number; kind: string; path: string; dataUrl: string } | null>;
  deleteAsset: (assetId: number) => Promise<{ deleted: boolean; id: number }>;
  setCover: (req: {
    bookId: number;
    assetId: number;
  }) => Promise<{ bookId: number; coverImageId: number; dataUrl: string | null }>;
  resetCover: (bookId: number) => Promise<{ bookId: number; coverImageId: null }>;
  coverInfo: (bookId: number) => Promise<{
    bookId: number;
    title: string;
    coverImageId: number | null;
    dataUrl: string | null;
  }>;
  setPortrait: (req: { characterId: number; assetId: number }) => Promise<{
    characterId: number;
    portraitImageId: number;
    dataUrl: string | null;
  }>;
  setWorldImage: (req: { elementId: number; assetId: number }) => Promise<{
    elementId: number;
    imageAssetId: number;
    dataUrl: string | null;
  }>;
}

// --- WP14 (план фазы 3, WP14): аудиокниги — звуковые файлы и сегменты ------

/** Звуковой файл (audio_asset): фрагмент озвучки или мастер главы. */
export interface AudioAssetView {
  id: number;
  book_id: number | null;
  chapter_id: number | null;
  scene_id: number | null;
  character_id: number | null;
  voice_id: number | null;
  provider: 'cloud' | 'local';
  model: string | null;
  voice: string | null;
  path: string;
  format: 'wav' | 'mp3';
  duration_ms: number;
  input_chars: number;
  cost_rub: number | null;
  status: 'draft' | 'ready' | 'failed';
  created_at: string;
  updated_at: string;
}

/** Сегмент озвучки главы (audio_segment) — строка текста + привязка к файлу. */
export interface AudioSegmentView {
  id: number;
  book_id: number;
  chapter_id: number;
  sort_order: number;
  kind: 'narration' | 'dialogue';
  character_id: number | null;
  text: string;
  voice_id: number | null;
  asset_id: number | null;
  status: 'draft' | 'ready' | 'failed';
  created_at: string;
  updated_at: string;
}

/** Байты файла для воспроизведения: рендерер создаёт Blob и играет через <audio>. */
export interface AudioReadResult {
  id: number;
  format: 'wav' | 'mp3';
  data: Uint8Array;
}

interface AudioApi {
  listAssets: (filter?: {
    bookId?: number;
    chapterId?: number;
    sceneId?: number;
    characterId?: number;
    voiceId?: number;
    status?: string;
  }) => Promise<AudioAssetView[]>;
  getAsset: (id: number) => Promise<AudioAssetView | null>;
  createAsset: (req: {
    bookId?: number;
    chapterId?: number;
    sceneId?: number | null;
    characterId?: number | null;
    voiceId?: number | null;
    provider?: 'cloud' | 'local';
    model?: string;
    voice?: string;
    format?: 'wav' | 'mp3';
    status?: 'draft' | 'ready' | 'failed';
    inputChars?: number;
    costRub?: number;
    durationMs?: number;
    fileName?: string;
    buf?: Uint8Array | number[];
  }) => Promise<AudioAssetView>;
  updateAsset: (
    id: number,
    patch: {
      chapterId?: number | null;
      sceneId?: number | null;
      characterId?: number | null;
      voiceId?: number | null;
      provider?: 'cloud' | 'local';
      model?: string | null;
      voice?: string | null;
      status?: 'draft' | 'ready' | 'failed';
      durationMs?: number;
      inputChars?: number;
      costRub?: number;
    }
  ) => Promise<AudioAssetView>;
  deleteAsset: (id: number) => Promise<{ deleted: boolean; id: number }>;
  read: (id: number) => Promise<AudioReadResult>;
  listSegments: (filter?: { bookId?: number; chapterId?: number }) => Promise<AudioSegmentView[]>;
  createSegment: (req: {
    bookId: number;
    chapterId: number;
    kind?: 'narration' | 'dialogue';
    text: string;
    characterId?: number | null;
    voiceId?: number | null;
    sortOrder?: number;
  }) => Promise<AudioSegmentView>;
  updateSegment: (
    id: number,
    patch: {
      text?: string;
      kind?: 'narration' | 'dialogue';
      characterId?: number | null;
      voiceId?: number | null;
      assetId?: number | null;
      status?: 'draft' | 'ready' | 'failed';
      sortOrder?: number;
    }
  ) => Promise<AudioSegmentView>;
  deleteSegment: (id: number) => Promise<{ deleted: boolean; id: number }>;
  reorderSegments: (chapterId: number, ids: number[]) => Promise<AudioSegmentView[]>;
  attachAsset: (segmentId: number, assetId: number) => Promise<AudioSegmentView>;
}

function requireAudio(): AudioApi {
  if (!api) throw new Error('Аудиокниги недоступны: приложение запущено вне Electron');
  return api.audio;
}

/** Список звуковых файлов (фильтры: книга, глава, сцена, персонаж, голос, статус). */
export const listAudioAssets = (filter?: {
  bookId?: number;
  chapterId?: number;
  sceneId?: number;
  characterId?: number;
  voiceId?: number;
  status?: string;
}): Promise<AudioAssetView[]> => requireAudio().listAssets(filter);

/** Один звуковой файл или null. */
export const getAudioAsset = (id: number): Promise<AudioAssetView | null> => requireAudio().getAsset(id);

/** Сохранение звукового файла из буфера (assets/audio/<bookId>/ + запись). */
export const createAudioAsset = (req: {
  bookId?: number;
  chapterId?: number;
  fileName?: string;
  buf?: Uint8Array | number[];
  format?: 'wav' | 'mp3';
  provider?: 'cloud' | 'local';
  model?: string;
  voice?: string;
  status?: 'draft' | 'ready' | 'failed';
  inputChars?: number;
  costRub?: number;
  durationMs?: number;
}): Promise<AudioAssetView> => requireAudio().createAsset(req);

/** Частичное обновление записи ассета (статус, метаданные; путь не меняется). */
export const updateAudioAsset = (
  id: number,
  patch: {
    chapterId?: number | null;
    sceneId?: number | null;
    characterId?: number | null;
    voiceId?: number | null;
    provider?: 'cloud' | 'local';
    model?: string | null;
    voice?: string | null;
    status?: 'draft' | 'ready' | 'failed';
    durationMs?: number;
    inputChars?: number;
    costRub?: number;
  }
): Promise<AudioAssetView> => requireAudio().updateAsset(id, patch);

/** Удаление ассета: файл + запись; segment.asset_id обнуляется каскадом. */
export const deleteAudioAsset = (id: number): Promise<{ deleted: boolean; id: number }> =>
  requireAudio().deleteAsset(id);

/** Байты файла для воспроизведения (Blob → <audio> в рендерере). */
export const readAudioAsset = (id: number): Promise<AudioReadResult> => requireAudio().read(id);

/** Список сегментов озвучки (по книге и/или главе, в порядке sort_order). */
export const listAudioSegments = (filter?: {
  bookId?: number;
  chapterId?: number;
}): Promise<AudioSegmentView[]> => requireAudio().listSegments(filter);

/** Новый сегмент озвучки главы. */
export const createAudioSegment = (req: {
  bookId: number;
  chapterId: number;
  kind?: 'narration' | 'dialogue';
  text: string;
  characterId?: number | null;
  voiceId?: number | null;
  sortOrder?: number;
}): Promise<AudioSegmentView> => requireAudio().createSegment(req);

/** Частичное обновление сегмента (текст, тип, привязки, порядок). */
export const updateAudioSegment = (
  id: number,
  patch: {
    text?: string;
    kind?: 'narration' | 'dialogue';
    characterId?: number | null;
    voiceId?: number | null;
    assetId?: number | null;
    status?: 'draft' | 'ready' | 'failed';
    sortOrder?: number;
  }
): Promise<AudioSegmentView> => requireAudio().updateSegment(id, patch);

/** Удаление сегмента (файл ассета не удаляется — он может быть мастером главы). */
export const deleteAudioSegment = (id: number): Promise<{ deleted: boolean; id: number }> =>
  requireAudio().deleteSegment(id);

/** Перестановка порядка сегментов главы (ids — новый порядок). */
export const reorderAudioSegments = (chapterId: number, ids: number[]): Promise<AudioSegmentView[]> =>
  requireAudio().reorderSegments(chapterId, ids);

/** Привязка аудиофайла к сегменту (asset_id + status='ready'). */
export const attachAudioAssetToSegment = (segmentId: number, assetId: number): Promise<AudioSegmentView> =>
  requireAudio().attachAsset(segmentId, assetId);

function requireTts(): TtsApi {
  if (!api) throw new Error('Облачный TTS недоступен: приложение запущено вне Electron');
  return api.tts;
}

/** Speech-модели провайдера (output_modalities содержит 'speech'). */
export const listTtsModels = (opts?: { apiKey?: string; baseUrl?: string }): Promise<TtsModelInfo[]> =>
  requireTts().listModels(opts);

/** Выбор модели озвучки (model_config.tts_model; null — сброс). */
export const setTtsModel = (modelId: string | null): Promise<AiSettingsConfig> => requireTts().setModel(modelId);

/** Настройки источника облачного TTS + наличие ключа. */
export const getTtsSettings = (): Promise<TtsSettingsView> => requireTts().settings();

/** Сохранение адреса источника TTS (пусто — вернуться к значению по умолчанию). */
export const saveTtsSettings = (patch: { tts_base_url?: string | null }): Promise<TtsSettingsView> =>
  requireTts().setSettings(patch);

/** Отдельный ключ TTS (пустое значение удаляет; иначе ключ хранится как 'tts'). */
export const saveTtsKey = (value: string): Promise<TtsSettingsView> => requireTts().saveKey(value);

/** Пробный отрывок: синтез короткого текста, результат — байты для <audio>. */
export const synthesizeTtsSample = (req: TtsSampleRequest): Promise<TtsSampleResult> => requireTts().sample(req);

function requireImages(): ImagesApi {
  if (!api) throw new Error('Арт-студия недоступна: приложение запущено вне Electron');
  return api.images;
}

function requireStudio(): StudioApi {
  if (!api) throw new Error('Арт-студия недоступна: приложение запущено вне Electron');
  return api.studio;
}

/** Image-модели провайдера (output_modalities содержит 'image'). */
export const listImageModels = (opts?: {
  provider?: string;
  apiKey?: string;
  baseUrl?: string;
}): Promise<ImageModelInfo[]> => requireImages().listModels(opts);

/** Выбор модели изображений (model_config.image_model; null — сброс). */
export const setImageModel = (modelId: string | null): Promise<unknown> => requireImages().setModel(modelId);

/** Пресеты стилей, пропорции и текущая модель изображений. */
export const getImagePresets = (): Promise<{
  presets: ImageStylePreset[];
  ratios: string[];
  imageModel: string | null;
  imageSource?: 'cloud' | 'local';
  imageLocalUrl?: string;
}> => requireImages().presets();

/**
 * Локальная генерация (ComfyUI): проверка соединения и список установленных
 * на сервере моделей (22.12.2026, бэклог §11 п.3). opts.baseUrl — черновик
 * адреса из поля UI.
 */
export const checkLocalImages = (opts?: { baseUrl?: string }): Promise<LocalImagesCheckResult> =>
  requireImages().localCheck(opts || {});

/** Запуск генерации (асинхронно: результат — события onImageDone/onImageError). */
export const generateStudioImage = (req: ImageGenerateRequest): Promise<{ requestId: string; started: boolean }> =>
  requireImages().generate(req);

/** Отмена активной генерации по requestId. */
export const cancelImageGeneration = (requestId: string): Promise<{ stopped: boolean }> =>
  requireImages().cancel(requestId);

/** Улучшение описания обложки текстовой моделью (шаблон cover_improve_task). */
export const improveCoverDescriptionApi = (req: {
  description: string;
  bookId?: number | null;
}): Promise<{ description: string }> => requireImages().improve(req);

export const onImageProgress = (
  callback: (payload: ImageProgressEvent) => void
): (() => void) | undefined => api?.images.onProgress(callback);

export const onImageDone = (callback: (payload: ImageDoneEvent) => void): (() => void) | undefined =>
  api?.images.onDone(callback);

export const onImageError = (callback: (payload: ImageErrorEvent) => void): (() => void) | undefined =>
  api?.images.onError(callback);

/** Галерея ассетов книги (фильтр kind: null — все). */
export const listBookAssets = (bookId: number, kind?: string | null): Promise<ImageAssetView[]> =>
  requireStudio().listAssets(bookId, kind);

/** Загрузка своего файла в галерею книги (копия в assets/ + запись). */
export const uploadBookAsset = (req: {
  bookId: number;
  kind?: string;
}): Promise<{ id: number; kind: string; path: string; dataUrl: string } | null> => requireStudio().upload(req);

/** Удаление ассета: файл + запись; связи обнуляются автоматически. */
export const deleteBookAsset = (assetId: number): Promise<{ deleted: boolean; id: number }> =>
  requireStudio().deleteAsset(assetId);

/** Установка обложки книги из ассета. */
export const setBookCoverAsset = (req: { bookId: number; assetId: number }): Promise<{
  bookId: number;
  coverImageId: number;
  dataUrl: string | null;
}> => requireStudio().setCover(req);

/** Сброс обложки книги (cover_image_id = NULL; файл остаётся). */
export const resetBookCoverAsset = (bookId: number): Promise<{ bookId: number; coverImageId: null }> =>
  requireStudio().resetCover(bookId);

/** Текущая обложка книги (блок «Текущая обложка»). */
export const getBookCoverInfo = (bookId: number): Promise<{
  bookId: number;
  title: string;
  coverImageId: number | null;
  dataUrl: string | null;
}> => requireStudio().coverInfo(bookId);

/** Портрет персонажа из ассета. */
export const setCharacterPortraitAsset = (req: { characterId: number; assetId: number }): Promise<{
  characterId: number;
  portraitImageId: number;
  dataUrl: string | null;
}> => requireStudio().setPortrait(req);

/** Изображение элемента мира из ассета. */
export const setWorldElementImage = (req: { elementId: number; assetId: number }): Promise<{
  elementId: number;
  imageAssetId: number;
  dataUrl: string | null;
}> => requireStudio().setWorldImage(req);

// --- WP18 (план фазы 3, WP18): конвейер озвучки — генерация, монтаж, экспорт

/** Настройки монтажа главы (meta на книгу): паузы, нормализация, битрейт MP3. */
export interface VoicegenMontageSettings {
  pauseMs: number;
  normalize: boolean;
  bitrateKbps: number;
}

/** Глава в сводке книги: прогресс озвучки и наличие мастера. */
export interface VoicegenChapterSummary {
  id: number;
  title: string;
  actName: string;
  total: number;
  ready: number;
  failed: number;
  draft: number;
  masterAssetId: number | null;
}

/** Сводка по книге для экрана «Озвучка». */
export interface VoicegenState {
  bookId: number;
  ttsModel: string | null;
  narratorVoiceId: number | null;
  montage: VoicegenMontageSettings;
  trashCount: number;
  chapters: VoicegenChapterSummary[];
}

/** Сегмент главы для редактора: имена голоса/персонажа, ассет, состояние. */
export interface VoicegenSegmentView extends AudioSegmentView {
  voice_name: string | null;
  character_name: string | null;
  /** Эффективный голос (явный или голос повествования для закадрового). */
  voiceId: number | null;
  voiceName: string | null;
  asset: AudioAssetView | null;
  /** ready — совпадает с текущим текстом/голосом/моделью; stale — устарел; empty; failed. */
  state: 'ready' | 'stale' | 'empty' | 'failed';
  error: string | null;
}

/** Результат voicegen:segments — глава целиком с настройками. */
export interface VoicegenSegmentsResult {
  bookId: number;
  chapterId: number;
  ttsModel: string | null;
  narratorVoiceId: number | null;
  narratorVoiceName: string | null;
  montage: VoicegenMontageSettings;
  /** Мастер главы (…_master.wav), если уже собран. */
  masterAssetId: number | null;
  masterDurationMs: number;
  segments: VoicegenSegmentView[];
}

/** Прогресс генерации (по одному событию на сегмент; phase: start|ok|skip|fail). */
export interface VoicegenProgressEvent {
  bookId: number;
  requestId: string;
  chapterId: number;
  index: number;
  total: number;
  segmentId: number;
  phase: 'start' | 'ok' | 'skip' | 'fail';
  durationMs?: number;
  error?: string;
}

/** Завершение генерации главы. */
export interface VoicegenDoneEvent {
  bookId: number;
  requestId: string;
  chapterId: number;
  ok: number;
  failed: number;
  skipped: number;
  total: number;
  stopped: boolean;
  elapsedMs: number;
}

/** Фатальная ошибка генерации (глава не озвучена; остановка автором — не ошибка). */
export interface VoicegenErrorEvent {
  bookId: number;
  requestId: string;
  chapterId: number;
  message: string;
}

/** Запись корзины сегментов: строка segment + привязка к файлу. */
export interface VoicegenTrashEntry {
  segmentId: number;
  chapterId: number;
  deletedAt: string;
  assetId: number | null;
  row: AudioSegmentView;
}

/** Результат экспорта мастера главы. */
export type VoicegenExportResult =
  | { saved: true; path: string; bytes: number; format: 'wav' | 'mp3'; durationMs: number }
  | { saved: false; cancelled: true };

interface VoicegenApi {
  state: (bookId: number) => Promise<VoicegenState>;
  segments: (bookId: number, chapterId: number) => Promise<VoicegenSegmentsResult>;
  generate: (bookId: number, chapterId: number) => Promise<{ requestId: string; total: number }>;
  stop: (requestId: string) => Promise<{ stopping: boolean }>;
  regenerateSegment: (
    segmentId: number
  ) => Promise<{ ok: boolean; skipped?: boolean; error?: string; segment: AudioSegmentView; asset?: AudioAssetView }>;
  setNarrator: (
    bookId: number,
    voiceId: number | null
  ) => Promise<{ narratorVoiceId: number | null; voiceName?: string }>;
  montage: (
    bookId: number,
    chapterId: number,
    opts?: { pauseMs?: number; normalize?: boolean; bitrateKbps?: number; music?: boolean }
  ) => Promise<{
    asset: AudioAssetView;
    durationMs: number;
    fragments: number;
    missing: { segmentId: number; reason: string }[];
    pauseMs: number;
    normalize: boolean;
    /** WP19: сведённая музыка главы (null — музыка не применялась). */
    music: { tracks: { id: number; name: string; volume: number }[]; errors: { name: string; reason: string }[] } | null;
  }>;
  export: (
    bookId: number,
    chapterId: number,
    req?: { format?: 'wav' | 'mp3'; bitrateKbps?: number; targetPath?: string }
  ) => Promise<VoicegenExportResult>;
  trashList: (bookId: number) => Promise<VoicegenTrashEntry[]>;
  trashSegment: (segmentId: number) => Promise<{ trashed: boolean; id: number }>;
  trashRestore: (bookId: number, segmentId: number) => Promise<{ restored: boolean; segment: AudioSegmentView }>;
  trashRemove: (bookId: number, segmentId: number) => Promise<{ removed: boolean; id: number }>;
  trashClear: (bookId: number) => Promise<{ cleared: boolean; removed: number }>;
  onProgress: (callback: (payload: VoicegenProgressEvent) => void) => () => void;
  onDone: (callback: (payload: VoicegenDoneEvent) => void) => () => void;
  onError: (callback: (payload: VoicegenErrorEvent) => void) => () => void;
}

function requireVoicegen(): VoicegenApi {
  if (!api) throw new Error('Озвучка недоступна: приложение запущено вне Electron');
  return api.voicegen;
}

/** Сводка по книге: главы, модель TTS, голос повествования, корзина. */
export const voicegenState = (bookId: number): Promise<VoicegenState> => requireVoicegen().state(bookId);

/** Сегменты главы для редактора (состояния ready/stale/empty/failed). */
export const voicegenSegments = (bookId: number, chapterId: number): Promise<VoicegenSegmentsResult> =>
  requireVoicegen().segments(bookId, chapterId);

/** Запуск генерации главы (очередь сегментов; прогресс — события). */
export const voicegenGenerate = (bookId: number, chapterId: number): Promise<{ requestId: string; total: number }> =>
  requireVoicegen().generate(bookId, chapterId);

/** Остановка генерации по requestId. */
export const voicegenStop = (requestId: string): Promise<{ stopping: boolean }> => requireVoicegen().stop(requestId);

/** Перегенерация одного сегмента (кнопка в редакторе). */
export const voicegenRegenerateSegment = (
  segmentId: number
): Promise<{ ok: boolean; skipped?: boolean; error?: string; segment: AudioSegmentView; asset?: AudioAssetView }> =>
  requireVoicegen().regenerateSegment(segmentId);

/** Назначить голос повествования книги (null — сброс). */
export const voicegenSetNarrator = (
  bookId: number,
  voiceId: number | null
): Promise<{ narratorVoiceId: number | null; voiceName?: string }> => requireVoicegen().setNarrator(bookId, voiceId);

/** Монтаж главы: склейка WAV-фрагментов в мастер с паузами; WP19 — сведение музыки главы. */
export const voicegenMontage = (
  bookId: number,
  chapterId: number,
  opts?: { pauseMs?: number; normalize?: boolean; bitrateKbps?: number; music?: boolean }
): Promise<{
  asset: AudioAssetView;
  durationMs: number;
  fragments: number;
  missing: { segmentId: number; reason: string }[];
  pauseMs: number;
  normalize: boolean;
  music: { tracks: { id: number; name: string; volume: number }[]; errors: { name: string; reason: string }[] } | null;
}> => requireVoicegen().montage(bookId, chapterId, opts);

/** Экспорт мастера главы (MP3 через lamejs-воркер; WAV — копия). */
export const voicegenExport = (
  bookId: number,
  chapterId: number,
  req?: { format?: 'wav' | 'mp3'; bitrateKbps?: number; targetPath?: string }
): Promise<VoicegenExportResult> => requireVoicegen().export(bookId, chapterId, req);

/** Корзина сегментов книги. */
export const voicegenTrashList = (bookId: number): Promise<VoicegenTrashEntry[]> => requireVoicegen().trashList(bookId);

/** Удалить сегмент в корзину (строка segment сохраняется, файл остаётся на диске). */
export const voicegenTrashSegment = (segmentId: number): Promise<{ trashed: boolean; id: number }> =>
  requireVoicegen().trashSegment(segmentId);

/** Восстановить сегмент из корзины (исходный id и привязки). */
export const voicegenTrashRestore = (
  bookId: number,
  segmentId: number
): Promise<{ restored: boolean; segment: AudioSegmentView }> => requireVoicegen().trashRestore(bookId, segmentId);

/** Удалить запись корзины безвозвратно (файл ассета удаляется). */
export const voicegenTrashRemove = (bookId: number, segmentId: number): Promise<{ removed: boolean; id: number }> =>
  requireVoicegen().trashRemove(bookId, segmentId);

/** Опустошить корзину книги (все файлы удаляются). */
export const voicegenTrashClear = (bookId: number): Promise<{ cleared: boolean; removed: number }> =>
  requireVoicegen().trashClear(bookId);

/** Событие прогресса генерации (фильтруйте по requestId). */
export const onVoicegenProgress = (
  callback: (payload: VoicegenProgressEvent) => void
): (() => void) | undefined => api?.voicegen.onProgress(callback);

/** Событие завершения генерации главы. */
export const onVoicegenDone = (callback: (payload: VoicegenDoneEvent) => void): (() => void) | undefined =>
  api?.voicegen.onDone(callback);

/** Событие фатальной ошибки генерации. */
export const onVoicegenError = (callback: (payload: VoicegenErrorEvent) => void): (() => void) | undefined =>
  api?.voicegen.onError(callback);

// --- WP19: музыка -----------------------------------------------------------------------------

/**
 * Музыкальная дорожка книги (music_track). chapter_id = null — дорожка для всей
 * книги (звучит в мастерах всех глав); иначе — только привязанной главы.
 * volume — 0…2 (0–200 %). Сведение в мастер выполняет voicegen.montage.
 */
export interface MusicTrackView {
  id: number;
  book_id: number;
  chapter_id: number | null;
  name: string;
  path: string;
  duration_ms: number;
  volume: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

/** Байты дорожки для воспроизведения: рендерер строит Blob и играет через <audio>. */
export interface MusicReadResult {
  id: number;
  name: string;
  durationMs: number;
  data: Uint8Array;
}

interface MusicApi {
  /** Диалог выбора WAV-файла → абсолютный путь или null (отмена). */
  pick: () => Promise<string | null>;
  list: (filter?: { bookId?: number; chapterId?: number }) => Promise<MusicTrackView[]>;
  get: (id: number) => Promise<MusicTrackView | null>;
  /** Копирование выбранного WAV в assets книги и создание записи. */
  create: (req: { bookId: number; filePath: string; chapterId?: number | null; name?: string; volume?: number }) =>
    Promise<MusicTrackView>;
  update: (
    id: number,
    patch: { name?: string; chapterId?: number | null; volume?: number; sortOrder?: number }
  ) => Promise<MusicTrackView>;
  remove: (id: number) => Promise<{ deleted: boolean; id: number }>;
  read: (id: number) => Promise<MusicReadResult>;
}

function requireMusic(): MusicApi {
  if (!api) throw new Error('Музыка недоступна: приложение запущено вне Electron');
  return api.music;
}

/** Диалог выбора WAV-файла (null — пользователь отменил). */
export const musicPick = (): Promise<string | null> => requireMusic().pick();

/** Список дорожек книги (фильтр chapterId — только главы книги, включая «для всей книги»). */
export const listMusicTracks = (filter?: { bookId?: number; chapterId?: number }): Promise<MusicTrackView[]> =>
  requireMusic().list(filter);

/** Одна дорожка или null. */
export const getMusicTrack = (id: number): Promise<MusicTrackView | null> => requireMusic().get(id);

/** Загрузить WAV-дорожку в книгу (копируется в assets; вне WAV — ошибка). */
export const musicCreate = (req: {
  bookId: number;
  filePath: string;
  chapterId?: number | null;
  name?: string;
  volume?: number;
}): Promise<MusicTrackView> => requireMusic().create(req);

/** Обновить дорожку (имя, привязка к главе, громкость 0–2, порядок). */
export const updateMusicTrack = (
  id: number,
  patch: { name?: string; chapterId?: number | null; volume?: number; sortOrder?: number }
): Promise<MusicTrackView> => requireMusic().update(id, patch);

/** Удалить дорожку (строка + файл). */
export const deleteMusicTrack = (id: number): Promise<{ deleted: boolean; id: number }> =>
  requireMusic().remove(id);

/** Байты дорожки для воспроизведения. */
export const readMusicTrack = (id: number): Promise<MusicReadResult> => requireMusic().read(id);