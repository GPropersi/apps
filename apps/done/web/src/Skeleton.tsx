// The loading placeholder shared by the screens that wait on a load.
export function Skeleton() {
  return (
    <section aria-label="Loading">
      <div className="skeleton w1" />
      <div className="skeleton w2" />
      <div className="skeleton w3" />
    </section>
  );
}
