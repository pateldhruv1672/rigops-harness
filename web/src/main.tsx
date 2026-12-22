import { StrictMode, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ThreadDetail, Trend, Triage } from "../../src/triage.js";
import "./style.css";

const REFRESH_MS = 30_000;

async function load<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`The tracker answered ${response.status}`);
  return (await response.json()) as T;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Links come from uploads and webhooks, so only web addresses are followed. */
const safeUrl = (url: string) => (/^https?:\/\//.test(url) ? url : undefined);
const number = (n: number) => n.toLocaleString("en", { maximumSignificantDigits: 4 });
const date = (iso: string) =>
  new Date(iso).toLocaleDateString("en", { day: "numeric", month: "short", year: "numeric" });

interface Ref {
  repo: string;
  number: number;
}

function App() {
  const [data, setData] = useState<Triage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Ref | null>(null);

  useEffect(() => {
    const refresh = () =>
      load<Triage>("/api/triage").then(
        (next) => {
          setData(next);
          setError(null);
        },
        (e: unknown) => setError(message(e)),
      );
    void refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(timer);
  }, []);
  const close = useCallback(() => setOpen(null), []);

  const regressed = data?.trends.filter((t) => t.regressed).length ?? 0;
  return (
    <>
      <header>
        <h1>RigOps triage</h1>
        {data && (
          <p className="soft">Updated {new Date(data.generated_at).toLocaleTimeString("en")}</p>
        )}
      </header>
      {error && (
        <p className="error" role="alert">
          Could not refresh: {error}. {data ? "Showing the last good data." : "Retrying."}
        </p>
      )}
      {data && (
        <main>
          <section>
            <h2>
              Blocked by hardware or tooling <span>{data.blocked.length}</span>
            </h2>
            {data.blocked.length === 0 && <p className="soft">Nothing is blocked.</p>}
            <ul>
              {data.blocked.map((b) => (
                <li key={`${b.repo}#${b.number}`}>
                  <button
                    type="button"
                    className="row"
                    aria-expanded={open?.repo === b.repo && open.number === b.number}
                    onClick={() => setOpen(b)}
                  >
                    <span className="days">
                      {b.days}
                      <small>{b.days === 1 ? "day" : "days"}</small>
                    </span>
                    <span>
                      <strong>{b.title}</strong>
                      <br />
                      <span className={b.by}>{b.reason}</span>
                      <br />
                      <span className="soft">
                        {b.repo}#{b.number}, {b.kind === "pr" ? "pull request" : "issue"} waiting on{" "}
                        {b.by}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
          <div>
            <section>
              <h2>
                Stale calibrations <span>{data.calibrations.length}</span>
              </h2>
              {data.calibrations.length === 0 && (
                <p className="soft">Every sensor is calibrated for its rig.</p>
              )}
              <ul>
                {data.calibrations.map((c) => (
                  <li key={c.id}>
                    <strong>{c.sensor_serial}</strong> on {c.rig}
                    <br />
                    <span className={c.status === "expiring" ? "soft" : "bad"}>{c.detail}</span>
                  </li>
                ))}
              </ul>
            </section>
            <section style={{ marginTop: 32 }}>
              <h2>
                Failing CI <span>{data.failing_ci.length}</span>
              </h2>
              {data.failing_ci.length === 0 && (
                <p className="soft">All open pull requests are green.</p>
              )}
              <ul>
                {data.failing_ci.map((c) => (
                  <li key={`${c.repo}#${c.number} ${c.name}`}>
                    <button
                      type="button"
                      className="row"
                      style={{ gridTemplateColumns: "minmax(0, 1fr)" }}
                      onClick={() => setOpen(c)}
                    >
                      <span>
                        <strong>{c.title}</strong>
                        <br />
                        <span className="bad">{c.name} failed</span>{" "}
                        <span className="soft">
                          on {c.repo}#{c.number}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          </div>
          <section className="wide">
            <h2>
              Bench trends{" "}
              <span>
                {regressed === 0 ? "no regressions" : `${regressed} of ${data.trends.length} worse`}
              </span>
            </h2>
            {data.trends.length === 0 && (
              <p className="soft">A trend appears after six runs of the same metric.</p>
            )}
            <div className="trends">
              {data.trends.map((t) => (
                <TrendChart key={`${t.rig} ${t.hw_rev} ${t.metric} ${t.unit}`} trend={t} />
              ))}
            </div>
          </section>
        </main>
      )}
      {open && <Detail target={open} onClose={close} />}
    </>
  );
}

function TrendChart({ trend: t }: { trend: Trend }) {
  const values = t.points.map((p) => p.value);
  const low = Math.min(...values, t.baseline);
  const range = Math.max(...values, t.baseline) - low || 1;
  const y = (v: number) => 60 - ((v - low) / range) * 56;
  const x = (i: number) => (i / Math.max(1, values.length - 1)) * 100;
  const direction = t.change >= 0 ? "above" : "below";
  const percent = `${Math.abs(t.change * 100).toFixed(0)}% ${direction} usual`;
  return (
    <article className="trend">
      <p>
        <strong>{t.metric.replaceAll("_", " ")}</strong>{" "}
        <span className="soft">
          {t.rig}, {t.hw_rev}
        </span>
      </p>
      <p>
        <strong>
          {number(t.latest)} {t.unit}
        </strong>{" "}
        <span className={t.regressed ? "bad" : "soft"}>{percent}</span>
      </p>
      <svg
        viewBox="0 0 100 64"
        preserveAspectRatio="none"
        role="img"
        aria-label={`${t.metric}: ${values.map(number).join(", ")} ${t.unit}`}
      >
        <line x1="0" x2="100" y1={y(t.baseline)} y2={y(t.baseline)} />
        <polyline points={values.map((v, i) => `${x(i)},${y(v)}`).join(" ")} />
        <polyline
          points={values
            .slice(-2)
            .map((v, i) => `${x(values.length - 2 + i)},${y(v)}`)
            .join(" ")}
          style={t.regressed ? { stroke: "var(--bad)", strokeWidth: 3 } : undefined}
        />
      </svg>
    </article>
  );
}

function Detail({ target, onClose }: { target: Ref; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<ThreadDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    dialog.current?.showModal();
    let current = true;
    load<ThreadDetail>(`/api/threads/${target.repo}/${target.number}`).then(
      (next) => current && setData(next),
      (e: unknown) => current && setError(message(e)),
    );
    return () => {
      current = false;
    };
  }, [target]);

  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="detail-title">
      <button type="button" className="close" onClick={() => dialog.current?.close()}>
        Close
      </button>
      <h2 id="detail-title">{data?.thread.title ?? `${target.repo}#${target.number}`}</h2>
      {error && <p className="bad">Could not load the details: {error}</p>}
      {data && <DetailBody data={data} />}
    </dialog>
  );
}

function DetailBody({ data }: { data: ThreadDetail }) {
  const { thread } = data;
  return (
    <>
      <p className="soft">
        <a href={safeUrl(thread.url)}>
          {thread.repo}#{thread.number}
        </a>{" "}
        by {thread.author}
      </p>
      {data.unresolved.length > 0 && (
        <ul style={{ marginTop: 16 }}>
          {data.unresolved.map((u) => (
            <li key={u} className="bad">
              {u}
            </li>
          ))}
        </ul>
      )}
      <Section title="Bench runs" empty="No bench run covers this code." items={data.bench_runs}>
        {(b) => (
          <li key={b.id}>
            <strong>{b.log_url ? <a href={safeUrl(b.log_url)}>{b.id}</a> : b.id}</strong>{" "}
            <span className={b.result === "pass" ? "good" : "bad"}>{b.result}</span> on {b.rig},{" "}
            {b.hw_rev}, {date(b.started_at)}
            {b.note && <p className="soft">{b.note}</p>}
          </li>
        )}
      </Section>
      <Section title="CI" empty="No workflow has run." items={data.ci_runs}>
        {(c) => (
          <li key={c.run_id}>
            <a href={safeUrl(c.url)}>{c.name}</a>{" "}
            <span className={c.conclusion === "success" ? "good" : "bad"}>
              {c.conclusion ?? c.status}
            </span>{" "}
            <code>{c.head_sha.slice(0, 8)}</code>
          </li>
        )}
      </Section>
      <Section title="Hardware" empty="No hardware revision is linked." items={data.hw_revisions}>
        {(r) => (
          <li key={r.name}>
            {r.name} {r.sha && <code>{r.sha.slice(0, 8)}</code>}
          </li>
        )}
      </Section>
      <Section title="Calibrations" empty="No calibration is linked." items={data.calibrations}>
        {(c) => (
          <li key={c.id}>
            <strong>{c.id}</strong> for {c.sensor_serial}, valid until {date(c.valid_until)}
          </li>
        )}
      </Section>
      <Section title="Agent attempts" empty="No agent has worked on this." items={data.agent_runs}>
        {(a) => (
          <li key={a.id}>
            <span className={a.status === "ready" ? "good" : "bad"}>
              {a.status === "ready" ? "All gates passed" : `Rejected, ${a.reason}`}
            </span>{" "}
            <code>{a.head_sha.slice(0, 8)}</code>{" "}
            {a.pr_url && <a href={safeUrl(a.pr_url)}>draft pull request</a>}
          </li>
        )}
      </Section>
      <Section title="Commits" empty="No commits have been pushed." items={data.commits}>
        {(c) => (
          <li key={c.sha}>
            <code>{c.sha.slice(0, 8)}</code> {c.message.split("\n")[0]}
          </li>
        )}
      </Section>
    </>
  );
}

function Section<T>(props: {
  title: string;
  empty: string;
  items: T[];
  children: (item: T) => React.ReactNode;
}) {
  return (
    <section>
      <h3>{props.title}</h3>
      {props.items.length === 0 ? (
        <p className="soft">{props.empty}</p>
      ) : (
        <ul>{props.items.map(props.children)}</ul>
      )}
    </section>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
