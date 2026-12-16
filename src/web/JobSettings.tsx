// Change a job from the website: when it runs, how often it is checked, and which
// members are told. The job itself is a file on the runner machine; the machine
// picks the change up at its next check-in and has the last word on what it takes.
import { useMemo, useState } from 'react';
import { type Member, type RunnerMachine, type Team, sendForJson, useJson } from './api';

type Job = RunnerMachine['jobs'][number];
type Event = 'success' | 'failure' | 'flag';

export interface SavedSetting {
  computer: string;
  job_name: string;
  schedule: NonNullable<Job['settings']>['schedule'];
  paused: boolean;
  check_every: 'daily' | 'weekly' | 'monthly' | null;
  retry: { times: number; wait_minutes: number } | null;
  tell: { team_id?: string; user_id?: string; on: Event[]; attach: boolean }[];
  rev: number;
  updated_at: string;
  updated_by: string | null;
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const EVENT_LABEL: Record<Event, string> = { success: 'Finishes', failure: 'Fails', flag: 'Is flagged' };

/** Where a change made on the website stands on the machine. */
export function changeState(job: Job, saved: SavedSetting | undefined): { text: string; tone: string; refused: string[] } | null {
  if (!saved || !job.settings) return null;
  if (job.settings.web_rev < saved.rev) return { text: 'A change from the website is waiting for the machine', tone: 'waiting', refused: [] };
  const refused = job.settings.web_refused ?? [];
  return { text: refused.length ? 'The machine took the change, with exceptions' : `Changed on the website${saved.updated_by ? ` by ${saved.updated_by}` : ''}, applied by the machine`, tone: refused.length ? 'fail' : 'muted', refused };
}

type Pick = { kind: 'team' | 'person'; id: string; name: string; sub: string };

export function JobSettingsForm({ machine, job, saved, onDone }: { machine: RunnerMachine; job: Job; saved: SavedSetting | undefined; onDone: (changed: boolean) => void }) {
  const s = job.settings!;
  // The machine has the last word, so once it holds the latest change the form starts from what the machine says.
  // Until then it starts from the change that is still on its way.
  const onItsWay = saved && s.web_rev < saved.rev ? saved : undefined;
  const start = onItsWay ? onItsWay.schedule : s.schedule;
  const members = useJson<{ members: Member[] }>('/api/members');
  const teams = useJson<{ teams: Team[] }>('/api/teams');
  const [has, setHas] = useState(Boolean(start));
  const [cadence, setCadence] = useState<'daily' | 'weekly' | 'monthly'>((start?.cadence as 'daily') ?? 'monthly');
  const [time, setTime] = useState(start?.time ?? '06:00');
  const [weekday, setWeekday] = useState(start?.weekday ?? 1);
  const [day, setDay] = useState(start?.day ?? 3);
  const [timezone, setTimezone] = useState(start?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [period, setPeriod] = useState(start?.period ?? 'previous_month');
  const [paused, setPaused] = useState(onItsWay ? onItsWay.paused : s.paused);
  const [check, setCheck] = useState<'daily' | 'weekly' | 'monthly'>(onItsWay?.check_every ?? s.check);
  // A runner that does not say what it does after a failed run is too old to try again, so the choice is not offered.
  const startRetry = onItsWay?.retry ?? s.retry;
  const [times, setTimes] = useState(startRetry?.times ?? 2);
  const [wait, setWait] = useState(startRetry?.wait_minutes ?? 15);
  const [tell, setTell] = useState(saved?.tell ?? []);
  const [find, setFind] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const everyone: Pick[] = useMemo(
    () => [
      ...(teams.state === 'ready' ? teams.data.teams.map((t) => ({ kind: 'team' as const, id: t.id, name: t.name, sub: `Group, ${t.member_ids.length === 1 ? '1 person' : `${t.member_ids.length} people`}` })) : []),
      ...(members.state === 'ready' ? members.data.members.map((m) => ({ kind: 'person' as const, id: m.id, name: m.display_name, sub: m.email })) : []),
    ],
    [teams, members],
  );
  const idOf = (t: SavedSetting['tell'][number]) => t.team_id ?? t.user_id ?? '';
  const words = find.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = words.length ? everyone.filter((p) => !tell.some((t) => idOf(t) === p.id) && words.every((w) => `${p.name} ${p.sub}`.toLowerCase().includes(w))).slice(0, 8) : [];
  const lockedSchedule = !s.may.schedule;
  const lockedPeople = s.may.recipients === false;
  const filesAllowed = s.may.recipients === 'files';
  const fromMachine = s.tell.filter((t) => t.via === 'machine');

  async function save() {
    setBusy(true);
    setError('');
    try {
      await sendForJson('PUT', '/api/job-settings', {
        computer: machine.computer, job: job.name, paused, check, ...(s.retry ? { retry: { times, wait_minutes: wait } } : {}),
        schedule: has ? { cadence, time, timezone, period, ...(cadence === 'weekly' ? { weekday } : {}), ...(cadence === 'monthly' ? { day } : {}) } : null,
        tell,
      });
      onDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="form settings job-form"
      aria-label={`Change ${job.name}`}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h3>
        Change <span className="mono">{job.name}</span> on {machine.computer}
      </h3>
      <p className="hint">The machine picks this up within a minute and has the last word. Every change is recorded in Activity.</p>

      <fieldset className="choice" disabled={lockedSchedule}>
        <legend>When it runs</legend>
        {lockedSchedule ? <p className="hint">The schedule is locked in the job file on the machine.</p> : null}
        <label>
          <input type="radio" name="has" checked={has} onChange={() => setHas(true)} /> On a schedule
        </label>
        <label>
          <input type="radio" name="has" checked={!has} onChange={() => setHas(false)} /> Only when someone asks
        </label>
      </fieldset>
      {has ? (
        <fieldset className="grid-fields" disabled={lockedSchedule}>
          <div className="field">
            <label htmlFor="js-cadence">How often</label>
            <select id="js-cadence" value={cadence} onChange={(e) => setCadence(e.currentTarget.value as 'daily')}>
              <option value="daily">Every day</option>
              <option value="weekly">Every week</option>
              <option value="monthly">Every month</option>
            </select>
          </div>
          {cadence === 'weekly' ? (
            <div className="field">
              <label htmlFor="js-weekday">Day of the week</label>
              <select id="js-weekday" value={weekday} onChange={(e) => setWeekday(Number(e.currentTarget.value))}>
                {DAYS.map((d, i) => (
                  <option key={d} value={i}>
                    {d}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {cadence === 'monthly' ? (
            <div className="field">
              <label htmlFor="js-day">Day of the month</label>
              <input id="js-day" type="number" min={1} max={28} value={day} onChange={(e) => setDay(Number(e.currentTarget.value))} />
            </div>
          ) : null}
          <div className="field">
            <label htmlFor="js-time">Time</label>
            <input id="js-time" type="time" value={time} onChange={(e) => setTime(e.currentTarget.value)} required />
          </div>
          <div className="field">
            <label htmlFor="js-tz">Time zone</label>
            <input id="js-tz" type="text" value={timezone} onChange={(e) => setTimezone(e.currentTarget.value)} autoComplete="off" spellCheck={false} required />
          </div>
          <div className="field">
            <label htmlFor="js-period">Each run is for</label>
            <select id="js-period" value={period} onChange={(e) => setPeriod(e.currentTarget.value)}>
              <option value="previous_month">The month before</option>
              <option value="current_month">The current month</option>
              <option value="none">No particular month</option>
            </select>
          </div>
          {s.retry ? (
            <>
              <div className="field">
                <label htmlFor="js-retry">If a run fails</label>
                <select id="js-retry" value={times} onChange={(e) => setTimes(Number(e.currentTarget.value))}>
                  <option value={0}>Do not try again</option>
                  <option value={1}>Try once more</option>
                  {[2, 3, 4, 5].map((n) => (
                    <option key={n} value={n}>
                      Try {n} more times
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="js-wait">Minutes between tries</label>
                <input id="js-wait" type="number" min={1} max={720} value={wait} onChange={(e) => setWait(Number(e.currentTarget.value))} disabled={times === 0} required />
              </div>
              <p className="hint wide">People are told when a try succeeds or the tries run out, not after each one.</p>
            </>
          ) : null}
          <label className="check-line">
            <input type="checkbox" checked={paused} onChange={(e) => setPaused(e.currentTarget.checked)} /> Paused: keep the schedule, but do not start by itself
          </label>
        </fieldset>
      ) : null}

      <div className="field">
        <label htmlFor="js-check">Health check</label>
        <select id="js-check" value={check} onChange={(e) => setCheck(e.currentTarget.value as 'daily')} disabled={lockedSchedule}>
          <option value="daily">Every day</option>
          <option value="weekly">Every week</option>
          <option value="monthly">Every month</option>
        </select>
      </div>

      <fieldset className="choice" disabled={lockedPeople}>
        <legend>Who is told by email</legend>
        {lockedPeople ? <p className="hint">Recipients are locked in the job file on the machine.</p> : null}
        {fromMachine.length ? (
          <p className="hint">
            Set on the machine, and not changed here:{' '}
            {fromMachine.map((t) => (t.kind === 'teams' ? 'a Teams channel' : t.people === 1 ? '1 email address' : `${t.people} email addresses`)).join(', ')}.
          </p>
        ) : null}
        {!lockedPeople ? (
          <>
            <div className="field">
              <label htmlFor="js-find">Find a group or a person</label>
              <input id="js-find" type="search" value={find} onChange={(e) => setFind(e.currentTarget.value)} placeholder="Name or email" autoComplete="off" />
              {matches.length ? (
                <ul className="found" aria-label="Matches">
                  {matches.map((p) => (
                    <li key={p.kind + p.id}>
                      <button
                        type="button"
                        onClick={() => {
                          setTell([...tell, { ...(p.kind === 'team' ? { team_id: p.id } : { user_id: p.id }), on: ['success', 'failure', 'flag'], attach: false }]);
                          setFind('');
                        }}
                      >
                        <span>{p.name}</span>
                        <span className="sub">{p.sub}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : words.length ? (
                <p className="hint">No group or person matches.</p>
              ) : null}
            </div>
            <ul className="chosen tell-list" aria-label="People and groups told by email">
              {tell.length === 0 ? <li className="muted">Nobody chosen on the website.</li> : null}
              {tell.map((t, i) => {
                const who = everyone.find((p) => p.id === idOf(t));
                const change = (patch: Partial<SavedSetting['tell'][number]>) => setTell(tell.map((x, j) => (j === i ? { ...x, ...patch } : x)));
                return (
                  <li key={idOf(t)}>
                    <span>
                      {who?.name ?? 'No longer here'}
                      <span className="sub">{who?.sub ?? ''}</span>
                      <span className="when">
                        {(Object.keys(EVENT_LABEL) as Event[]).map((e) => (
                          <label key={e}>
                            <input type="checkbox" checked={t.on.includes(e)} onChange={(ev) => change({ on: ev.currentTarget.checked ? [...t.on, e] : t.on.filter((x) => x !== e) })} /> {EVENT_LABEL[e]}
                          </label>
                        ))}
                        <label title={filesAllowed ? undefined : 'Sending files to people chosen here has to be allowed in the job file on the machine.'}>
                          <input type="checkbox" checked={t.attach && filesAllowed} disabled={!filesAllowed} onChange={(ev) => change({ attach: ev.currentTarget.checked })} /> With the files
                        </label>
                      </span>
                    </span>
                    <button type="button" className="button secondary small" onClick={() => setTell(tell.filter((_, j) => j !== i))} aria-label={`Remove ${who?.name ?? 'this entry'}`}>
                      Remove
                    </button>
                  </li>
                );
              })}
            </ul>
            {!filesAllowed ? <p className="hint">People chosen here get the message, not the files. Your IT can allow files in the job file on the machine.</p> : null}
          </>
        ) : null}
      </fieldset>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="actions">
        <button className="button" type="submit" disabled={busy}>
          {busy ? 'Saving…' : 'Save and send to the machine'}
        </button>
        <button type="button" className="button secondary" onClick={() => onDone(false)}>
          Cancel
        </button>
      </div>
    </form>
  );
}
