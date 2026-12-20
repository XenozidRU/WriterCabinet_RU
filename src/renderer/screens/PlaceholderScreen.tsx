interface PlaceholderScreenProps {
  title: string;
  task: string;
  spec: string;
}

// Заглушка раздела фазы 1/2: показывает, что и по какой части ТЗ будет реализовано.
export default function PlaceholderScreen({ title, task, spec }: PlaceholderScreenProps) {
  return (
    <section className="screen">
      <h1>{title}</h1>
      <p className="screen__subtitle">Раздел в разработке</p>
      <div className="card">
        <h2>{task}</h2>
        <p className="placeholder-note">
          Основание: {spec}. Этапы и задачи — в плане разработки
          (<code>..\ПЛАН_разработки_этап0_и_фаза1.md</code>).
        </p>
      </div>
    </section>
  );
}