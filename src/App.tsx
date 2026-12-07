import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getDisc, getLineupWithFallback, getWeatherReport } from './api/client';
import type { BagProfileSummary, RecommendationRequest } from './api/types';
import type {
  BagEntry,
  BagLineupResponse,
  Disc,
  PlayerProfile,
  RecommendationFilters,
  Weather,
  WeatherReport,
} from './api/types';
import { useSessionState } from './lib/session';
import { countByDisc, entryKey, newEntry, resolvedByEntry, withUniqueKeys } from './lib/bagEntries';
import { MAX_BAG_SIZE } from './lib/validate';
import { parseBag, parseBagModelId, parseProfile } from './lib/validate';
import type { FlightContext } from './lib/flight';
import { downloadBag, parseBagFile } from './lib/bagFile';
import { DiscSearch } from './components/DiscSearch';
import { DiscCard } from './components/DiscCard';
import { ProfilePicker, type SkillInput } from './components/ProfilePicker';
import { SettingsStatus } from './components/SettingsStatus';
import { parseRating } from './lib/pdga';
import { setTheme, useTheme } from './lib/theme';
import { useAccountSettings } from './lib/useAccountSettings';
import type { SettingsSnapshot } from './lib/accountSettings';
import { InfoTip } from './components/InfoTip';
import { WeatherToggle } from './components/WeatherToggle';
import { StabilitySpeedMap } from './components/StabilitySpeedMap';
import { Lineup } from './components/Lineup';
import { RecommendationCard } from './components/RecommendationCard';
import { BrandPanel } from './components/BrandPanel';
import { inferBrands, joinNames, resolveBrands } from './lib/brands';
import { BagPicker } from './components/BagPicker';
import { ProfileBar } from './components/ProfileBar';
import { AuthBar } from './components/AuthBar';
import { ThemeToggle } from './components/ThemeToggle';
import { PrimaryLogo } from './components/Logo';
import { MaintenanceNotice } from './components/MaintenanceNotice';

const DEFAULT_PROFILE: PlayerProfile = {
  skillLevel: 'INTERMEDIATE',
  throwingStyle: 'BACKHAND',
  courseType: 'MIXED',
};

function Section({
  step,
  title,
  hint,
  children,
  aside,
}: {
  /** Omitted for sections that are not part of the numbered path through the page. */
  step?: number;
  title: string;
  hint?: string;
  children: React.ReactNode;
  aside?: React.ReactNode;
}) {
  return (
    <section className="section">
      <header className="section__header">
        {step !== undefined && <span className="section__step">{step}</span>}
        <div>
          <h2 className="section__title">{title}</h2>
          {hint && <p className="section__hint">{hint}</p>}
        </div>
        {aside && <div className="section__aside">{aside}</div>}
      </header>
      {children}
    </section>
  );
}

export default function App() {
  // Validated on restore: a session saved before the API rewrite holds a
  // different disc shape, and rendering it used to take the whole page down.
  const [bag, setBag, resetBag] = useSessionState<BagEntry[]>('bag', [], parseBag);
  const [profile, setProfile] = useSessionState<PlayerProfile>('profile', DEFAULT_PROFILE, parseProfile);

  /** Which already-analysed environment is on screen. Not an analysis input. */
  const [authEpoch, setAuthEpoch] = useState(0);
  const [weather, setWeather] = useState<Weather>('NORMAL');

  /** Catalog id of the bag being carried; the server prices the load from it. */
  const [bagModelId, setBagModelId] = useSessionState<number | undefined>(
    'bagModel',
    undefined,
    parseBagModelId,
  );

  const [report, setReport] = useState<WeatherReport | null>(null);
  /** Slot-by-slot lineup per weather, cleared whenever a fresh report arrives. */
  const [lineup, setLineup] = useState<Partial<Record<Weather, BagLineupResponse>>>({});
  const [lineupLoading, setLineupLoading] = useState(false);
  const [filters, setFilters] = useSessionState<RecommendationFilters>('filters', {});
  /** Whether skill is entered as a level or as a PDGA rating, and the rating as typed. */
  const [skillInput, setSkillInput] = useSessionState<SkillInput>(
    'skillInput',
    { mode: 'level', rating: '' },
    (raw) => {
      if (typeof raw !== 'object' || raw === null) return null;
      const r = raw as Record<string, unknown>;
      return (r.mode === 'level' || r.mode === 'pdga') && typeof r.rating === 'string' && r.rating.length <= 4
        ? { mode: r.mode, rating: r.rating }
        : null;
    },
  );
  /** Suggest from the brands already in the bag. On by default; the player can opt out. */
  const [matchBag, setMatchBag] = useSessionState<boolean>('matchBagBrands', true, (raw) =>
    typeof raw === 'boolean' ? raw : null,
  );
  const { theme } = useTheme();
  /** Everything about the player that follows them across devices once signed in. */
  const localSettings = useMemo<SettingsSnapshot>(
    () => ({
      skillLevel: profile.skillLevel,
      skillInputMode: skillInput.mode,
      pdgaRating: parseRating(skillInput.rating),
      throwingStyle: profile.throwingStyle,
      courseType: profile.courseType,
      theme,
    }),
    [profile, skillInput, theme],
  );
  const settingsSync = useAccountSettings(localSettings, (chosen) => {
    if (chosen.skillLevel || chosen.throwingStyle || chosen.courseType) {
      setProfile((p) => ({
        skillLevel: chosen.skillLevel ?? p.skillLevel,
        throwingStyle: chosen.throwingStyle ?? p.throwingStyle,
        courseType: chosen.courseType ?? p.courseType,
      }));
    }
    if (chosen.skillInputMode || chosen.pdgaRating != null) {
      setSkillInput((cur) => ({
        mode: chosen.skillInputMode ?? cur.mode,
        rating: chosen.pdgaRating != null ? String(chosen.pdgaRating) : cur.rating,
      }));
    }
    if (chosen.theme) setTheme(chosen.theme);
  });
  /** Weathers where the brand filter matched nothing and the pick is from other brands. */
  const [widened, setWidened] = useState<Partial<Record<Weather, boolean>>>({});

  const inferred = useMemo(() => inferBrands(bag), [bag]);
  const brandChoice = useMemo(
    () => resolveBrands({ chosen: filters.brands, inferred, matchBag }),
    [filters.brands, inferred, matchBag],
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The disc just added from a result, so it can be undone from wherever the player is. */
  const [justAdded, setJustAdded] = useState<{ discId: string; label: string } | null>(null);
  const [transfer, setTransfer] = useState<{ tone: 'ok' | 'error'; message: string } | null>(null);

  const resultRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const ctx: FlightContext = { profile, weather };
  const result = report?.[weather] ?? null;
  const resolvedEntries = useMemo(
    () => resolvedByEntry(bag, result?.analysis.resolvedBag ?? []),
    [bag, result],
  );

  /**
   * New discs go to the top, where the player is looking while they iterate, and
   * repeats are allowed: owning two of one mold, at different wear or plastic,
   * is a real bag.
   */
  const addDisc = (disc: Disc) => setBag((b) => (b.length >= MAX_BAG_SIZE ? b : [newEntry(disc, b), ...b]));

  const updateDisc = (id: string, patch: Partial<BagEntry>) =>
    setBag((b) => b.map((d) => (entryKey(d) === id ? { ...d, ...patch } : d)));

  /**
   * The single shape sent to every endpoint, and stored in a saved profile.
   *
   * Optional blocks are omitted rather than sent empty: `filters: {}` and a
   * half-populated `carriedBag` carry no meaning, and keeping the body minimal
   * avoids asking the server to interpret placeholders.
   *
   * Brands come from `brandChoice`: the ones picked by hand, else the bag's own.
   * - `anyBrand` drops the brand filter, for the "closest from other brands" search.
   * - `savedOnly` sends only brands the player picked. A saved profile must not
   *   freeze today's inferred brands, or loading it later would present them as a
   *   deliberate choice.
   */
  const buildRequest = useCallback(
    (
      weatherFor: Weather,
      opts: { anyBrand?: boolean; savedOnly?: boolean } = {},
    ): RecommendationRequest => {
      const brands = opts.anyBrand
        ? []
        : opts.savedOnly
          ? (filters.brands ?? [])
          : brandChoice.brands;
      const activeFilters = {
        ...(brands.length ? { brands } : {}),
        ...(filters.excludeBrands?.length ? { excludeBrands: filters.excludeBrands } : {}),
        ...(filters.maxSpeed !== undefined ? { maxSpeed: filters.maxSpeed } : {}),
      };
      return {
        bag: bag.map((d) => ({
          discId: d.id,
          // Omit rather than null: unset means "use the published numbers".
          ...(d.plastic ? { plastic: d.plastic } : {}),
          ...(d.weightGrams !== undefined ? { weightGrams: d.weightGrams } : {}),
          ...(d.wear ? { wear: d.wear } : {}),
        })),
        profile,
        conditions: { weather: weatherFor },
        ...(Object.keys(activeFilters).length ? { filters: activeFilters } : {}),
        ...(bagModelId !== undefined ? { carriedBag: { bagModelId } } : {}),
      };
    },
    [bag, profile, filters, bagModelId, brandChoice],
  );

  /**
   * Restores a saved profile. Disc ids come back without catalog detail, so
   * each is re-fetched to rebuild the cards; anything the catalog no longer
   * knows is dropped rather than rendered half-empty.
   */
  const loadProfileRequest = async (request: RecommendationRequest, saved: BagProfileSummary) => {
    setReport(null);
    setLineup({});
    // Your game belongs to the player, not the bag, so a saved bag's embedded
    // profile is deliberately not applied here.
    if (request.filters) setFilters(request.filters);
    setBagModelId(request.carriedBag?.bagModelId);

    const resolved = await Promise.all(
      request.bag.map(async (entry): Promise<BagEntry | null> => {
        try {
          const disc = await getDisc(entry.discId);
          return {
            ...disc,
            plastic: entry.plastic ?? undefined,
            weightGrams: entry.weightGrams ?? undefined,
            wear: entry.wear ?? undefined,
          };
        } catch {
          return null;
        }
      }),
    );
    const discs = withUniqueKeys(resolved.filter((d): d is BagEntry => d !== null));
    setBag(discs);

    const missing = request.bag.length - discs.length;
    setTransfer({
      tone: missing ? 'error' : 'ok',
      message: missing
        ? `Loaded “${saved.name}” — ${missing} disc${missing === 1 ? '' : 's'} no longer in the catalog and ${missing === 1 ? 'was' : 'were'} dropped.`
        : `Loaded “${saved.name}” — ${discs.length} disc${discs.length === 1 ? '' : 's'}.`,
    });
  };

  const removeDisc = (id: string) => {
    const next = bag.filter((d) => entryKey(d) !== id);
    setBag(next);
    if (!next.length) setReport(null);
  };

  useEffect(() => {
    if (!justAdded) return;
    const id = setTimeout(() => setJustAdded(null), 9000);
    return () => clearTimeout(id);
  }, [justAdded]);

  useEffect(() => {
    if (!transfer) return;
    const id = setTimeout(() => setTransfer(null), 7000);
    return () => clearTimeout(id);
  }, [transfer]);

  const exportBag = () => {
    downloadBag({ bag, profile, bagModelId });
    setTransfer({
      tone: 'ok',
      message: `Saved ${bag.length} disc${bag.length === 1 ? '' : 's'}. Keep the file — importing it restores this bag and your profile.`,
    });
  };

  const importBag = async (file: File) => {
    const parsed = parseBagFile(await file.text());
    if (!parsed.ok) {
      setTransfer({ tone: 'error', message: parsed.error });
      return;
    }
    setBag(parsed.data.bag);
    setProfile(parsed.data.profile);
    setBagModelId(parsed.data.bagModelId);
    setReport(null);
    setError(null);
    setTransfer({
      tone: 'ok',
      message: `Loaded ${parsed.data.bag.length} disc${parsed.data.bag.length === 1 ? '' : 's'} from ${file.name}.`,
    });
  };

  /**
   * Fingerprint of everything the analysis depends on. The re-run effect below
   * compares against it, so it only fires when something actually changed. Without
   * this it also fired on the render where the first result appeared, repeating a
   * just-finished analysis 250ms later.
   */
  const requestKey = useMemo(() => JSON.stringify(buildRequest('NORMAL')), [buildRequest]);
  const analyzedKey = useRef<string | null>(null);

  const analyze = useCallback(
    async (scroll = false) => {
      if (!bag.length) return;
      analyzedKey.current = requestKey;
      setLoading(true);
      setError(null);
      try {
        // Every weather is analysed together so the environment toggle below
        // the result switches between finished answers.
        const { conditions: _conditions, ...base } = buildRequest('NORMAL');
        const { conditions: _wider, ...anyBrand } = buildRequest('NORMAL', { anyBrand: true });
        // With a brand filter active, a weather it leaves empty is retried without it.
        const data = await getWeatherReport(base, brandChoice.brands.length ? anyBrand : undefined);
        setReport(data.report);
        setWidened(data.widened);
        setLineup({});
        if (scroll)
          requestAnimationFrame(() =>
            resultRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
          );
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Something went wrong.');
      } finally {
        setLoading(false);
      }
    },
    [bag.length, buildRequest, brandChoice.brands.length, requestKey],
  );

  // The lineup is a second call and can be slow when the embedding service is
  // down and retrieval falls back, so it runs after the headline result rather
  // than holding it up.
  useEffect(() => {
    if (!report?.[weather] || lineup[weather]) return;

    const controller = new AbortController();
    setLineupLoading(true);
    getLineupWithFallback(
      buildRequest(weather),
      brandChoice.brands.length ? buildRequest(weather, { anyBrand: true }) : undefined,
      { signal: controller.signal },
    )
      .then((data) => setLineup((l) => ({ ...l, [weather]: data })))
      .catch(() => {
        // The headline recommendation still stands without the lineup.
      })
      .finally(() => setLineupLoading(false));

    return () => controller.abort();
    // `bag`, `profile` and `filters` are already baked into `report`; keying on
    // them would fire a second lineup before the new report lands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report, weather, lineup]);

  // Once a result is on screen, a change to anything it depends on re-runs it.
  const hasReport = report !== null;
  useEffect(() => {
    if (!hasReport || !bag.length) return;
    if (analyzedKey.current === requestKey) return;
    const id = setTimeout(() => void analyze(), 250);
    return () => clearTimeout(id);
  }, [hasReport, analyze, bag.length, requestKey]);

  /**
   * Alternatives come back without a slot or category, so fetch the canonical
   * catalog record rather than guessing at the fields the map and cards need.
   */
  const addFromRecommendation = async (discId: string) => {
    if (bag.length >= MAX_BAG_SIZE) {
      setTransfer({ tone: 'error', message: `A bag holds up to ${MAX_BAG_SIZE} discs. Remove one to add another.` });
      return;
    }
    try {
      const disc = await getDisc(discId);
      addDisc(disc);
      // The analysis re-runs on its own now that the bag changed, so the next
      // gap appears without another click. This says so, and offers the way back.
      setJustAdded({ discId, label: `${disc.brand} ${disc.name}` });
    } catch (err) {
      setTransfer({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Could not add that disc.',
      });
    }
  };

  /** Drops the most recently added copy of that disc, which is the topmost one. */
  const undoAdd = () => {
    if (!justAdded) return;
    const { discId } = justAdded;
    setBag((b) => {
      const at = b.findIndex((d) => d.id === discId);
      return at < 0 ? b : b.filter((_, i) => i !== at);
    });
    setJustAdded(null);
  };

  const clearAll = () => {
    setJustAdded(null);
    resetBag();
    setReport(null);
    setError(null);
  };

  return (
    <div className="app">
      <header className="app__header">
        <h1 className="app__brand">
          <PrimaryLogo height={40} />
        </h1>
        <div className="app__actions">
          <ThemeToggle />
          <AuthBar onChange={() => setAuthEpoch((n) => n + 1)} />
        </div>
      </header>

      <MaintenanceNotice />

      <main className="app__main">
        <Section
          step={1}
          title="Build your bag"
          hint="Search the catalog and pick the discs you actually throw. Open a card to set its plastic, weight and wear — the server folds all three into how the disc actually flies."
          aside={
            <div className="toolbar">
              <input
                ref={fileInputRef}
                type="file"
                accept="application/json,.json"
                className="sr-only"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  // Reset so re-picking the same file fires change again.
                  e.target.value = '';
                  if (file) void importBag(file);
                }}
              />
              <span className="import-group">
                <button
                  type="button"
                  className="button button--ghost"
                  title="Load a bag you saved earlier with Export bag"
                  onClick={() => fileInputRef.current?.click()}
                >
                  Import bag
                </button>
                <InfoTip label="How importing a bag works" title="Importing a bag">
                  <p>
                    <strong>Import bag</strong> loads a bag you saved earlier with <strong>Export bag</strong>.
                  </p>
                  <ol>
                    <li>
                      Build a bag, then click <strong>Export bag</strong>. It downloads a small{' '}
                      <code>.json</code> file. The button appears once you've added a disc.
                    </li>
                    <li>
                      Whenever you like, click <strong>Import bag</strong> and choose that file.
                    </li>
                  </ol>
                  <p>
                    It brings back your discs (with plastic, weight and wear), your player profile and your
                    bag. It <em>replaces</em> the bag you're building now. Brand picks and the weather
                    aren't saved.
                  </p>
                  <p className="infotip__note">Only files exported from this app will load.</p>
                </InfoTip>
              </span>
              {bag.length > 0 && (
                <>
                  <button type="button" className="button button--ghost" onClick={exportBag}>
                    Export bag
                  </button>
                  <button type="button" className="button button--ghost button--danger" onClick={clearAll}>
                    Clear bag
                  </button>
                </>
              )}
            </div>
          }
        >
          <DiscSearch counts={countByDisc(bag)} onSelect={addDisc} />

          {transfer && (
            <p
              className={`transfer-note${transfer.tone === 'error' ? ' transfer-note--error' : ''}`}
              role="status"
            >
              {transfer.message}
            </p>
          )}

          <ProfileBar
            refreshKey={authEpoch}
            buildRequest={() => (bag.length ? buildRequest(weather, { savedOnly: true }) : null)}
            onLoad={(request, saved) => void loadProfileRequest(request, saved)}
            disabled={!bag.length}
          />

          {bag.length === 0 ? (
            <p className="empty">
              Your bag is empty. Start with the discs you reach for most — or import a bag you exported
              earlier.
            </p>
          ) : (
            <>
              <p className="bag__count">
                {bag.length} disc{bag.length === 1 ? '' : 's'} in the bag
              </p>
              <div className="bag-grid">
                {bag.map((disc) => (
                  <DiscCard
                    key={entryKey(disc)}
                    disc={disc}
                    ctx={ctx}
                    resolved={resolvedEntries.get(entryKey(disc))}
                    onRemove={() => removeDisc(entryKey(disc))}
                    onChange={(patch) => updateDisc(entryKey(disc), patch)}
                  />
                ))}
              </div>
            </>
          )}
        </Section>

        {bag.length > 0 && (
          <Section
            step={2}
            title="What you're carrying"
            hint="Disc weights come from the cards above; the bag comes from the catalog, and the server prices the load."
          >
            <BagPicker
              bagModelId={bagModelId}
              discCount={bag.length}
              carriedBag={lineup[weather]?.carriedBag ?? null}
              carryWeight={lineup[weather]?.carryWeight ?? null}
              betterFittingBags={lineup[weather]?.betterFittingBags ?? []}
              onChange={setBagModelId}
            />
          </Section>
        )}

        <Section
          step={bag.length ? 3 : 2}
          title="Your game"
          hint="Three answers. They change how each disc's line is modelled."
          aside={<SettingsStatus state={settingsSync} />}
        >
          <ProfilePicker
            profile={profile}
            onChange={setProfile}
            skillInput={skillInput}
            onSkillInputChange={setSkillInput}
          />
        </Section>

        {bag.length > 0 && (
          <Section
            step={4}
            title="Coverage"
            hint="Where your bag sits on speed and stability — and where it doesn't."
            aside={
              result && (
                <div className="score">
                  <span className="score__value">{result.analysis.coverageScore}</span>
                  <span className="score__label">coverage</span>
                </div>
              )
            }
          >
            <StabilitySpeedMap
              bag={bag}
              gaps={result?.explainability.flightGaps ?? []}
              recommended={result?.recommendation}
            />
            {result?.analysis.notes.map((n) => (
              <p key={n} className="note">
                {n}
              </p>
            ))}
            {result?.analysis.unresolvedEntries.map((n) => (
              <p key={n} className="note note--warn">
                Could not resolve “{n}” against the catalog.
              </p>
            ))}
          </Section>
        )}

        <div className="analyze" ref={resultRef}>
          {!report && (
            <button
              type="button"
              className="button button--cta button--lg"
              disabled={!bag.length || loading}
              onClick={() => void analyze(true)}
            >
              {loading ? 'Analyzing every condition…' : 'Recommend my next disc'}
            </button>
          )}
          {!bag.length && <p className="analyze__hint">Add at least one disc to get a recommendation.</p>}
          {error && (
            <p className="error" role="alert">
              {error}{' '}
              <button type="button" className="button button--ghost" onClick={() => void analyze()}>
                Retry
              </button>
            </p>
          )}
        </div>

        {report && result && (
          <>
            <section className="section environment">
              <header className="section__header">
                <div>
                  <h2 className="section__title">Playing conditions</h2>
                  <p className="section__hint">
                    All five were analysed with your bag. Switch between them to see how the advice and the
                    flight lines change — no re-analysis needed.
                  </p>
                </div>
              </header>
              <WeatherToggle weather={weather} onChange={setWeather} />
            </section>

            {widened[weather] && brandChoice.brands.length > 0 && (
              <p className="widened-note" role="status">
                <strong>No {joinNames(brandChoice.brands)} disc fits your biggest gap.</strong> This is the
                closest match from other brands.{' '}
                {brandChoice.source === 'bag' && (
                  <button type="button" className="link-button" onClick={() => setMatchBag(false)}>
                    Stop matching my bag
                  </button>
                )}
              </p>
            )}

            <div className={loading ? 'is-refreshing' : undefined}>
              <RecommendationCard
                data={result}
                ctx={ctx}
                onAddToBag={(id) => void addFromRecommendation(id)}
              />
            </div>

            {/* Not asked up front: suggestions already follow the brands in the bag. This is only
                for seeing the same gaps filled from other makers, once there is a result to compare. */}
            <Section
              title="Want to see other brands?"
              hint="Suggestions follow the brands already in your bag. Change that to see the same gaps filled by other makers."
            >
              <BrandPanel
                filters={filters}
                onFiltersChange={setFilters}
                inferred={inferred}
                source={brandChoice.source}
                effective={brandChoice.brands}
                matchBag={matchBag}
                onMatchBagChange={setMatchBag}
              />
            </Section>

            {lineup[weather] ? (
              <Lineup
                data={lineup[weather]}
                ctx={ctx}
                bagIds={bag.map((d) => d.id)}
                brandNames={brandChoice.brands}
                onAddToBag={(id) => void addFromRecommendation(id)}
              />
            ) : (
              <p className="lineup__pending">
                {lineupLoading
                  ? 'Analysing every slot — this one takes longer than the headline pick.'
                  : 'Slot-by-slot lineup unavailable for these conditions.'}
              </p>
            )}
          </>
        )}
      </main>

      {justAdded && (
        <div className="toast" role="status">
          <span>
            Added <strong>{justAdded.label}</strong> to the top of your bag.{' '}
            {loading ? 'Checking what is still missing…' : 'Your gaps are being updated.'}
          </span>
          <span className="toast__actions">
            <button type="button" className="link-button" onClick={undoAdd}>
              Undo
            </button>
            <button
              type="button"
              className="link-button"
              onClick={() => {
                window.scrollTo({ top: 0, behavior: 'smooth' });
                setJustAdded(null);
              }}
            >
              View bag
            </button>
          </span>
        </div>
      )}

      <footer className="app__footer">
        <p>
          Your bag lives in this tab until you save it. Signed in, your game and theme follow your account
          to every device. Flight curves are a model, not a promise.
        </p>
      </footer>
    </div>
  );
}
