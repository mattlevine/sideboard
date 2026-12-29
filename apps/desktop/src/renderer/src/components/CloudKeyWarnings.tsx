import { useCloudKeyWarnings } from '../lib/cloud-key-warnings';
import '../styles/connectors.css';

/** Above the Needs you inbox: a cloud automation stops running when its key expires. */
export function CloudKeyWarnings() {
  const warnings = useCloudKeyWarnings();
  if (!warnings.length) return null;
  return (
    <section className="needs-you-connectors" aria-label="Keys about to expire">
      {warnings.map((warning) => (
        <div key={`${warning.id}:${warning.key}`} className="connector-request">
          <div className="connector-request-text">
            <div>
              {warning.key} for <strong>{warning.name}</strong>{' '}
              {warning.days > 0 ? `expires in ${warning.days} days` : 'has expired'}
            </div>
            <div className="settings-hint">
              Expiry date {warning.expires}. Add a new key to the automation and approve its cloud runs again.
            </div>
          </div>
        </div>
      ))}
    </section>
  );
}
