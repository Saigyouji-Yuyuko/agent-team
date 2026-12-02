// A new agent: its model, and the reasoning effort the model takes.
import { describe, it, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { AddAgentDialog } from "../src/workspace/dialogs";
import type { ModelOption } from "../src/state/useServer";

const models: ModelOption[] = [
  {
    id: "claude-opus-5-5",
    label: "Opus 5.5",
    backend: "claude",
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "cursor/gemini-4-argon",
    label: "Gemini 4 Argon",
    backend: "cursor",
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
  },
  { id: "cursor/composer-2.5", label: "Composer", backend: "cursor", effortLevels: [] },
  {
    id: "agy/gemini-4-carbon",
    label: "Gemini 4 Carbon",
    backend: "agy",
    effortLevels: ["low", "medium", "high"],
    effort: "high",
    defaultEffort: "medium",
  },
];

const dialog = () => {
  const onAdd = vi.fn();
  const utils = render(
    <AddAgentDialog
      presets={[{ name: "Kisara", avatar: "k.jpg", color: "#D8A0D8" }]}
      models={models}
      accounts={[]}
      onClose={() => {}}
      onAdd={onAdd}
    />,
  );
  const model = () => utils.getByText("Model").parentElement!.querySelector("select")!;
  const effort = () => utils.queryByLabelText("Reasoning effort") as HTMLSelectElement | null;
  const levels = () => [...effort()!.options].map((o) => o.textContent);
  return { ...utils, onAdd, model, effort, levels };
};

describe("adding an agent", () => {
  it("adds the model and effort it shows when a backend's new list lost the ones chosen", () => {
    const onAdd = vi.fn();
    const props = {
      presets: [{ name: "Kisara", avatar: "k.jpg", color: "#D8A0D8" }],
      accounts: [],
      onClose: () => {},
      onAdd,
    };
    const utils = render(<AddAgentDialog {...props} models={models} />);
    const model = () => utils.getByText("Model").parentElement!.querySelector("select")!;
    const effort = () => utils.queryByLabelText("Reasoning effort") as HTMLSelectElement | null;
    fireEvent.change(model(), { target: { value: "agy/gemini-4-carbon" } });
    fireEvent.change(effort()!, { target: { value: "high" } });
    // A `models` message while the dialog is open: Carbon lost the level.
    const carbon: ModelOption = {
      ...models[3],
      effortLevels: ["low", "medium"],
      effort: undefined,
    };
    utils.rerender(<AddAgentDialog {...props} models={[models[0], carbon]} />);
    expect(model().value).toBe("agy/gemini-4-carbon");
    expect(effort()!.value).toBe("");
    fireEvent.click(utils.getByText("Add"));
    expect(onAdd.mock.calls[0].slice(1)).toEqual([
      "agy/gemini-4-carbon",
      "k.jpg",
      "#D8A0D8",
      undefined,
      undefined,
    ]);
    // Then agy lists another model in its place.
    const xenon: ModelOption = { id: "agy/gemini-5-xenon", label: "Xenon", backend: "agy" };
    utils.rerender(<AddAgentDialog {...props} models={[models[0], xenon]} />);
    expect(model().value).toBe("claude-opus-5-5");
    // Opus has the level that was chosen.
    expect(effort()!.value).toBe("high");
    fireEvent.click(utils.getByText("Add"));
    expect(onAdd.mock.calls[1]).toEqual([
      "Kisara",
      "claude-opus-5-5",
      "k.jpg",
      "#D8A0D8",
      undefined,
      "high",
    ]);
  });

  it("offers the effort levels of the model chosen, its default first", () => {
    const d = dialog();
    expect(d.levels()).toEqual(["default", "low", "medium", "high", "xhigh", "max"]);
    fireEvent.change(d.model(), { target: { value: "cursor/gemini-4-argon" } });
    expect(d.levels()).toEqual(["default (medium)", "low", "medium", "high"]);
    fireEvent.change(d.model(), { target: { value: "cursor/composer-2.5" } });
    expect(d.effort()).toBeNull();
  });

  it("adds it at the effort chosen, kept across models that have it", () => {
    const d = dialog();
    fireEvent.change(d.effort()!, { target: { value: "high" } });
    fireEvent.change(d.model(), { target: { value: "cursor/gemini-4-argon" } });
    expect(d.effort()!.value).toBe("high");
    fireEvent.change(d.model(), { target: { value: "claude-opus-5-5" } });
    fireEvent.change(d.effort()!, { target: { value: "max" } });
    // Gemini has no max: back to its default.
    fireEvent.change(d.model(), { target: { value: "cursor/gemini-4-argon" } });
    expect(d.effort()!.value).toBe("");
    fireEvent.change(d.effort()!, { target: { value: "low" } });
    fireEvent.click(d.getByText("Add"));
    expect(d.onAdd).toHaveBeenCalledWith(
      "Kisara",
      "cursor/gemini-4-argon",
      "k.jpg",
      "#D8A0D8",
      undefined,
      "low",
    );
  });

  it("groups the models by backend, agy's under Antigravity", () => {
    const d = dialog();
    const groups = [...d.model().querySelectorAll("optgroup")].map((g) => [
      g.label,
      [...g.querySelectorAll("option")].map((o) => o.value),
    ]);
    expect(groups).toEqual([
      ["Claude", ["claude-opus-5-5"]],
      ["Cursor", ["cursor/gemini-4-argon", "cursor/composer-2.5"]],
      ["Antigravity", ["agy/gemini-4-carbon"]],
    ]);
    fireEvent.change(d.model(), { target: { value: "agy/gemini-4-carbon" } });
    expect(d.levels()).toEqual(["default (high)", "low", "medium", "high"]);
    fireEvent.click(d.getByText("Add"));
    expect(d.onAdd.mock.calls[0][1]).toBe("agy/gemini-4-carbon");
  });

  it("groups dsh's models under DeepSeek Harness and CodeBuddy's under CodeBuddy", () => {
    const onAdd = vi.fn();
    const d = render(
      <AddAgentDialog
        presets={[{ name: "Kisara", avatar: "k.jpg", color: "#D8A0D8" }]}
        models={[
          ...models,
          {
            id: "dsh/deepseek-v4-pro",
            label: "DeepSeek V4 Pro",
            backend: "dsh",
            effortLevels: ["off", "low", "high", "max"],
            defaultEffort: "high",
          },
          { id: "codebuddy/default", label: "CodeBuddy", backend: "codebuddy", effortLevels: [] },
        ]}
        accounts={[]}
        onClose={() => {}}
        onAdd={onAdd}
      />,
    );
    const model = d.getByText("Model").parentElement!.querySelector("select")!;
    const groups = [...model.querySelectorAll("optgroup")].map((g) => [
      g.label,
      [...g.querySelectorAll("option")].map((o) => o.value),
    ]);
    expect(groups.slice(-2)).toEqual([
      ["DeepSeek Harness", ["dsh/deepseek-v4-pro"]],
      ["CodeBuddy", ["codebuddy/default"]],
    ]);
    fireEvent.change(model, { target: { value: "dsh/deepseek-v4-pro" } });
    const effort = d.getByLabelText("Reasoning effort") as HTMLSelectElement;
    expect([...effort.options].map((o) => o.textContent)).toEqual([
      "default (high)",
      "off",
      "low",
      "high",
      "max",
    ]);
    fireEvent.change(model, { target: { value: "codebuddy/default" } });
    expect(d.queryByLabelText("Reasoning effort")).toBeNull();
    fireEvent.click(d.getByText("Add"));
    expect(onAdd.mock.calls[0][1]).toBe("codebuddy/default");
  });

  it("leaves the effort to the model when none is chosen", () => {
    const d = dialog();
    fireEvent.click(d.getByText("Add"));
    expect(d.onAdd.mock.calls[0][5]).toBeUndefined();
  });
});
