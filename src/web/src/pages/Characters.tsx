import { useEffect, useState } from "react";
import { Box, MapPin, Palette, Plus, UsersRound } from "lucide-react";
import { api, usePoll, type ElementKind, type Preset } from "../lib/api";
import { Button, Dialog, Empty, Field, PageHead, Seg, Skeleton, useStudio } from "../components/ui";
import { CharacterLooksPanel } from "../components/character-looks";
import { ElementsVaultPanel } from "../components/elements-vault";
import { CHARACTER_NAME_MAX, checkCharacterNameInput, codePoints } from "../lib/looks";

// Versioned looks support draft editing, validation, locking, forking and archiving.

function NewCharacter({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const { toast } = useStudio();
  const [name, setName] = useState("");
  const [role, setRole] = useState("anchor");
  useEffect(() => {
    if (open) (setName(""), setRole("anchor"));
  }, [open]);
  const check = checkCharacterNameInput(name);
  const create = async () => {
    try {
      await api("/api/presets", { body: { name: name.trim(), role } });
      onCreated();
      onClose();
      toast(`${name.trim()} created — add reference images and a voice`);
    } catch (e) {
      toast((e as Error).message, "error");
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New character"
      description="A character locks a look (reference images for MiniMax-H3) and a default ElevenLabs voice."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={create} disabled={!check.ok}>Create character</Button>
        </>
      }
    >
      <form className="grid cols-2" onSubmit={(e) => (e.preventDefault(), check.ok && void create())}>
        <Field label="Name" error={check.message} aside={<span className="xs faint num">{codePoints(name)}/{CHARACTER_NAME_MAX}</span>}>
          <input className="input" autoFocus placeholder="Chet Weights" value={name} aria-label="Character name" onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Role">
          <select className="select" value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">
            <option value="anchor">Anchor</option>
            <option value="reporter">Reporter</option>
            <option value="guest">Guest</option>
            <option value="narrator">Narrator</option>
          </select>
        </Field>
      </form>
    </Dialog>
  );
}

export function Characters() {
  const presets = usePoll(() => api<{ presets: Preset[] }>("/api/presets?includeArchived=1").then((r) => r.presets), 0);
  const [vaultTab, setVaultTab] = useState<"characters" | ElementKind>("characters");
  const [open, setOpen] = useState(false);
  const [elementCreateOpen, setElementCreateOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const all = presets.data ?? [];
  const active = all.filter((p) => !p.archived);
  const archived = all.filter((p) => p.archived);
  const selected = active.find((p) => p.id === selectedId) ?? archived.find((p) => p.id === selectedId) ?? active[0] ?? null;

  const newLabel =
    vaultTab === "characters"
      ? "New character"
      : vaultTab === "location"
        ? "New location"
        : vaultTab === "prop"
          ? "New prop"
          : "New style";

  return (
    <>
      <PageHead
        title="Characters & @Elements Vault"
        sub={"Versioned continuity vault: lock character looks, locations, props and HEX color palettes into immutable SHA-256 revisions for multi-shot consistency."}
        actions={
          <Button
            variant="primary"
            icon={<Plus />}
            onClick={() => (vaultTab === "characters" ? setOpen(true) : setElementCreateOpen(true))}
          >
            {newLabel}
          </Button>
        }
      />
      <div style={{ marginBottom: 16, maxWidth: 620 }}>
        <Seg
          block
          value={vaultTab}
          onChange={setVaultTab}
          options={[
            { value: "characters", label: "Characters", icon: <UsersRound /> },
            { value: "location", label: "Locations", icon: <MapPin /> },
            { value: "prop", label: "Props", icon: <Box /> },
            { value: "style", label: "Styles & Palettes", icon: <Palette /> },
          ]}
        />
      </div>
      {vaultTab !== "characters" ? (
        <ElementsVaultPanel
          kind={vaultTab}
          createOpen={elementCreateOpen}
          onOpenCreate={() => setElementCreateOpen(true)}
          onCloseCreate={() => setElementCreateOpen(false)}
        />
      ) : presets.loading && !presets.data ? (
        <div className="grid cols-2">{[0, 1].map((i) => <Skeleton key={i} h={420} r={14} />)}</div>
      ) : !all.length ? (
        <div className="card">
          <Empty icon={<UsersRound />} title="No characters yet" action={<Button variant="primary" icon={<Plus />} onClick={() => setOpen(true)}>Create a character</Button>}>
            Add a few stills of your anchor or reporter and pick their ElevenLabs voice.
          </Empty>
        </div>
      ) : (
        <div className="looks-layout">
          <aside className="char-list" aria-label="Characters">
            {active.map((p) => (
              <button key={p.id} type="button" className={`char-item ${selected?.id === p.id ? "on" : ""}`} onClick={() => setSelectedId(p.id)} aria-pressed={selected?.id === p.id}>
                <span className="thumb">
                  {p.ref_image_urls[0] ? <img src={p.ref_image_urls[0]} alt="" /> : <span className="grid" style={{ placeItems: "center", height: "100%" }}><UsersRound size={16} className="faint" /></span>}
                </span>
                <span className="grow">
                  <span className="small strong truncate" style={{ display: "block" }}>{p.name}</span>
                  <span className="xs faint truncate" style={{ display: "block" }}>{[p.role, p.voice_name ?? p.voice_id ?? "no voice"].filter(Boolean).join(" · ")}</span>
                </span>
              </button>
            ))}
            {archived.length > 0 && (
              <div className="stack sm" style={{ marginTop: 10 }}>
                <div className="panel-title"><span>Archived · history</span></div>
                {archived.map((p) => (
                  <button key={p.id} type="button" className={`char-item ${selected?.id === p.id ? "on" : ""}`} onClick={() => setSelectedId(p.id)} aria-pressed={selected?.id === p.id}>
                    <span className="thumb">
                      {p.ref_image_urls[0] ? <img src={p.ref_image_urls[0]} alt="" /> : <span className="grid" style={{ placeItems: "center", height: "100%" }}><UsersRound size={16} className="faint" /></span>}
                    </span>
                    <span className="grow">
                      <span className="small strong truncate" style={{ display: "block" }}>{p.name} <span className="badge" style={{ height: 16, padding: "0 5px", fontSize: 10 }}>Archived</span></span>
                      <span className="xs faint truncate" style={{ display: "block" }}>read-only</span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </aside>
          {selected ? (
            <CharacterLooksPanel character={selected} onCharacterChange={presets.refresh} />
          ) : (
            <div className="card">
              <Empty icon={<UsersRound />} title="Select a character">Pick a character to manage its looks.</Empty>
            </div>
          )}
        </div>
      )}
      <NewCharacter open={open} onClose={() => setOpen(false)} onCreated={presets.refresh} />
    </>
  );
}
