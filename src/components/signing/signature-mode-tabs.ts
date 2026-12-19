"use client";

import {
  createElement,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from "react";
import { Tabs as TabsPrimitive } from "radix-ui";

export type SignatureMode = "drawn" | "saved" | "typed" | "uploaded";

export type SignatureModeTabsPrimitives = {
  Content: ComponentType<ComponentProps<typeof TabsPrimitive.Content>>;
  List: ComponentType<ComponentProps<typeof TabsPrimitive.List>>;
  Root: ComponentType<ComponentProps<typeof TabsPrimitive.Root>>;
  Trigger: ComponentType<ComponentProps<typeof TabsPrimitive.Trigger>>;
};

export type SignatureModeTabsProps = {
  drawnPanel: ReactNode;
  mode: SignatureMode;
  onModeChange: (mode: SignatureMode) => void;
  primitives?: SignatureModeTabsPrimitives;
  // The Upload and Saved tabs are shown only when their panel is given.
  savedPanel?: ReactNode;
  typedPanel: ReactNode;
  uploadedPanel?: ReactNode;
};

const defaultPrimitives: SignatureModeTabsPrimitives = {
  Content: TabsPrimitive.Content,
  List: TabsPrimitive.List,
  Root: TabsPrimitive.Root,
  Trigger: TabsPrimitive.Trigger,
};

const triggerClassName =
  "segmented-item h-auto min-h-10 flex-1 data-active:bg-white data-active:text-(--fg) data-active:shadow-[0_1px_3px_rgba(28,29,43,0.12)] after:hidden";

type Panel = {
  className: string;
  label: string;
  node: ReactNode;
  value: SignatureMode;
};

export function SignatureModeTabs({
  drawnPanel,
  mode,
  onModeChange,
  primitives = defaultPrimitives,
  savedPanel,
  typedPanel,
  uploadedPanel,
}: SignatureModeTabsProps) {
  const panels: Panel[] = [
    {
      className: "min-w-0 space-y-4",
      label: "Type",
      node: typedPanel,
      value: "typed",
    },
    {
      className: "well min-w-0 p-3",
      label: "Draw",
      node: drawnPanel,
      value: "drawn",
    },
  ];

  if (uploadedPanel !== undefined) {
    panels.push({
      className: "well min-w-0 space-y-3 p-3",
      label: "Upload",
      node: uploadedPanel,
      value: "uploaded",
    });
  }

  if (savedPanel !== undefined) {
    panels.push({
      className: "well min-w-0 space-y-3 p-3",
      label: "Saved",
      node: savedPanel,
      value: "saved",
    });
  }

  return createElement(
    primitives.Root,
    {
      className: "min-w-0 gap-5",
      onValueChange: (value: string) => {
        const panel = panels.find((candidate) => candidate.value === value);

        if (panel) {
          onModeChange(panel.value);
        }
      },
      value: mode,
    },
    createElement(
      primitives.List,
      {
        className:
          "segmented flex h-auto w-full p-1 group-data-horizontal/tabs:h-auto",
      },
      ...panels.map((panel) =>
        createElement(
          primitives.Trigger,
          { className: triggerClassName, key: panel.value, value: panel.value },
          panel.label,
        ),
      ),
    ),
    // Every tabpanel stays mounted in the DOM so every tab's aria-controls
    // target always resolves. An inactive panel is hidden and its contents
    // unmount so the drawing canvas re-seeds cleanly when revisited, and
    // omitting tabindex lets Tab move straight into the active panel's
    // focusable control.
    ...panels.map((panel) =>
      createElement(
        primitives.Content,
        {
          className: panel.className,
          forceMount: true,
          hidden: mode !== panel.value,
          key: panel.value,
          tabIndex: undefined,
          value: panel.value,
        },
        mode === panel.value ? panel.node : null,
      ),
    ),
  );
}
