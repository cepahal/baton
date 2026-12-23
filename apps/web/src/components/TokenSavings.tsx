import { useLocalUsage } from "../hooks/useLocalSessions.js";
import { tokenSavings } from "../lib/token-savings.js";

export function TokenSavings() {
  const usage = useLocalUsage(true);
  const savings = usage ? tokenSavings(usage.history) : undefined;
  return (
    <section className="token-savings" aria-label="Tokens saved">
      <h3>Tokens saved</h3>
      {savings ? (
        <>
          <p className="token-savings-total">{savings.saved.toLocaleString()}</p>
          <p className="delegation-why">
            Tokens local models handled in the past 7 days instead of cloud agents,{" "}
            {(savings.share * 100).toFixed(1)}% of {savings.delegated.toLocaleString()} delegated
            tokens.
          </p>
        </>
      ) : (
        <p className="delegation-why" role="status">
          Waiting for Santaro’s usage. Nothing can be measured while it is offline.
        </p>
      )}
    </section>
  );
}
