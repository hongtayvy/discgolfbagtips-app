// Set to null to take the banner down.
const MESSAGE: string | null =
  'We’re re-embedding our disc models. The changes will be up shortly.';

export function MaintenanceNotice() {
  if (!MESSAGE) return null;
  return (
    <div className="maintenance" role="status">
      <strong>Maintenance in progress.</strong> {MESSAGE}
    </div>
  );
}
