import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ColumnConfig } from "@/app/components/shared/types";
import { SkillEditColumnModal } from "../skills/SkillEditColumnModal";
import { AddColumnModal } from "./AddColumnModal";
import { TREditColumnMenu } from "./TREditColumnMenu";

// The three places a column is edited show the same icon-only controls: a
// cross on each tag, and a chevron that opens the presets. Each is named, and
// what opens something says whether it is open.

const COLUMN = {
    index: 0,
    name: "Risk",
    prompt: "Rate the risk",
    format: "tag",
    tags: ["High", "Low"],
} as ColumnConfig;

function removeHigh() {
    fireEvent.click(screen.getByRole("button", { name: "Remove tag High" }));
    expect(
        screen.queryByRole("button", { name: "Remove tag High" }),
    ).not.toBeInTheDocument();
    expect(
        screen.getByRole("button", { name: "Remove tag Low" }),
    ).toBeInTheDocument();
}

function togglePresets() {
    const presets = screen.getByRole("button", { name: "Column presets" });
    expect(presets).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(presets);
    expect(presets).toHaveAttribute("aria-expanded", "true");
    return presets;
}

describe("column editors", () => {
    it("name a review's column menu and the tags in it", () => {
        render(
            <TREditColumnMenu column={COLUMN} onSave={vi.fn()} onDelete={vi.fn()} />,
        );
        const options = screen.getByRole("button", {
            name: "Column options for Risk",
        });
        expect(options).toHaveAttribute("aria-expanded", "false");

        fireEvent.click(options);

        expect(options).toHaveAttribute("aria-expanded", "true");
        removeHigh();
    });

    it("name a skill column's tags and presets", () => {
        render(
            <SkillEditColumnModal
                column={COLUMN}
                onClose={vi.fn()}
                onSave={vi.fn()}
                onDelete={vi.fn()}
            />,
        );
        removeHigh();
        togglePresets();
    });

    it("name a new column's tags and presets", async () => {
        const user = userEvent.setup();
        render(
            <AddColumnModal
                open
                existingCount={0}
                onClose={vi.fn()}
                onAdd={vi.fn()}
            />,
        );
        togglePresets();
        fireEvent.click(screen.getByRole("button", { name: "No Preset" }));

        await user.click(screen.getByLabelText("Format"));
        await user.click(await screen.findByRole("menuitem", { name: "Tags" }));
        await user.type(screen.getByLabelText("Tags"), "High,Low,");
        removeHigh();
    });
});
