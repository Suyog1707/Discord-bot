/** An on/off setting: a real checkbox drawn as a switch, so it submits as one. */
export function SwitchField({
  name,
  label,
  help,
  defaultChecked,
}: {
  name: string;
  label: string;
  help: string;
  defaultChecked: boolean;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3.5">
      <input
        type="checkbox"
        role="switch"
        name={name}
        defaultChecked={defaultChecked}
        className="bg-input checked:bg-song before:bg-background relative mt-0.5 h-6 w-11 shrink-0 cursor-pointer appearance-none rounded-full transition-colors before:absolute before:left-[3px] before:top-[3px] before:size-[18px] before:rounded-full before:transition-transform checked:before:translate-x-5"
      />
      <span>
        <span className="block font-medium">{label}</span>
        <span className="text-muted-foreground block max-w-[62ch] text-sm">{help}</span>
      </span>
    </label>
  );
}
