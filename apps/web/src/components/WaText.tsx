import { waFormat } from '../lib';

export default function WaText({ text }: { text: string }) {
  return (
    <>
      {waFormat(text).map((s, i) => {
        let el: React.ReactNode = s.t;
        if (s.m) el = <code>{el}</code>;
        if (s.b) el = <strong>{el}</strong>;
        if (s.i) el = <em>{el}</em>;
        if (s.s) el = <s>{el}</s>;
        return <span key={i}>{el}</span>;
      })}
    </>
  );
}
