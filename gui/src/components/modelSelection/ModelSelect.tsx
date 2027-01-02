import { selectActiveSession } from "../../redux/slices/sessionSlice";
import {
  ArrowPathIcon,
  Cog6ToothIcon,
  PlusIcon,
} from "@heroicons/react/24/outline";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../../context/Auth";
import { AddModelForm } from "../../forms/AddModelForm";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { setDialogMessage, setShowDialog } from "../../redux/slices/uiSlice";
import { updateSelectedModelByRole } from "../../redux/thunks/updateSelectedModelByRole";
import { getMetaKeyLabel, isMetaEquivalentKeyPressed } from "../../util";
import { CONFIG_ROUTES } from "../../util/navigation";
import {
  Button,
  Listbox,
  ListboxButton,
  ListboxOption,
  ListboxOptions,
  useFontSize,
} from "../ui";

interface ModelOptionProps {
  option: Option;
  idx: number;
  showMissingApiKeyMsg: boolean;
  isSelected?: boolean;
}

interface Option {
  value: string;
  title: string;
  apiKey?: string;
  sourceFile?: string;
  isAutoDetected?: boolean;
}

function modelSelectTitle(model: any): string {
  if (model?.title) return model?.title;
  if (model?.model !== undefined && model?.model.trim() !== "") {
    if (model?.class_name) {
      return `${model?.class_name} - ${model?.model}`;
    }
    return model?.model;
  }
  return model?.class_name;
}

/**makeshift way to close the headlessui listbox due to absence of open state on the listbox */
function closeDropDown(button: HTMLButtonElement | null) {
  if (!button) return;
  button.classList.add("hidden");
  setTimeout(() => {
    button.classList.remove("hidden");
  });
}

function ModelOption({
  option,
  idx,
  showMissingApiKeyMsg,
  isSelected,
}: ModelOptionProps) {
  const navigate = useNavigate();

  function handleOptionClick(e: any) {
    if (showMissingApiKeyMsg) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function handleConfigureClick(e: React.MouseEvent) {
    e.stopPropagation();
    navigate(CONFIG_ROUTES.MODELS);
  }

  return (
    <ListboxOption
      key={idx}
      disabled={showMissingApiKeyMsg}
      value={option.value}
      onClick={handleOptionClick}
      data-selected={isSelected ? "true" : "false"}
      className="chat-input-popup-option kiro-model-panel-option group"
    >
      <span className="kiro-model-panel-option-check" aria-hidden="true">
        {isSelected && <i className="kiro-icon codicon codicon-check" />}
      </span>
      <div className="chat-input-popup-option-content">
        <div className="kiro-model-panel-option-header">
          <span className="chat-input-popup-option-name">{option.title}</span>
          {option.isAutoDetected && (
            <span className="text-description-muted text-[10px] italic">
              (autodetected)
            </span>
          )}
          {showMissingApiKeyMsg && (
            <span className="text-description-muted ml-1.5 text-[10px] italic">
              (Missing API key)
            </span>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="text-description-muted hover:enabled:text-foreground my-0 ml-auto h-4 w-4 p-0 opacity-0 transition-opacity group-hover:opacity-100"
            onClick={handleConfigureClick}
          >
            <Cog6ToothIcon className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
    </ListboxOption>
  );
}

function ModelSelect() {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();

  const isInEdit = useAppSelector(
    (store) => selectActiveSession(store).isInEdit,
  );
  const config = useAppSelector((state) => state.config.config);
  const isConfigLoading = useAppSelector((state) => state.config.loading);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [options, setOptions] = useState<Option[]>([]);
  const [sortedOptions, setSortedOptions] = useState<Option[]>([]);
  const [filter, setFilter] = useState("");
  const { selectedProfile } = useAuth();
  const tinyFont = useFontSize(-4);

  let selectedModel = null;
  let allModels = null;
  if (isInEdit) {
    allModels = config.modelsByRole.edit;
    selectedModel = config.selectedModelByRole.edit;
  }
  if (!selectedModel) {
    selectedModel = config.selectedModelByRole.chat;
  }
  if (!allModels || allModels.length === 0) {
    allModels = config.modelsByRole.chat;
  }

  // Sort so that options without an API key are at the end
  useEffect(() => {
    const alphaSort = options.sort((a, b) => a.title.localeCompare(b.title));
    const enabledOptions = alphaSort.filter((option) => option.apiKey !== "");
    const disabledOptions = alphaSort.filter((option) => option.apiKey === "");

    const sorted = [...enabledOptions, ...disabledOptions];

    setSortedOptions(sorted);
  }, [options]);

  useEffect(() => {
    setOptions(
      allModels.map((model) => {
        return {
          value: model.title,
          title: modelSelectTitle(model),
          apiKey: model.apiKey,
          sourceFile: model.sourceFile,
          isAutoDetected: model.isFromAutoDetect,
        };
      }),
    );
  }, [allModels]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "'" &&
        isMetaEquivalentKeyPressed(event as any) &&
        !event.shiftKey // To prevent collisions w/ assistant toggle logic
      ) {
        if (!selectedProfile) {
          return;
        }

        const direction = event.shiftKey ? -1 : 1;
        const currentIndex = options.findIndex(
          (option) => option.value === selectedModel?.title,
        );
        let nextIndex = (currentIndex + 1 * direction) % options.length;
        if (nextIndex < 0) nextIndex = options.length - 1;
        const newModelTitle = options[nextIndex].value;

        void dispatch(
          updateSelectedModelByRole({
            selectedProfile,
            role: "chat",
            modelTitle: newModelTitle,
          }),
        );
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [options, selectedModel]);

  function onClickAddModel(e: MouseEvent) {
    e.stopPropagation();
    e.preventDefault();

    closeDropDown(buttonRef.current);

    dispatch(setShowDialog(true));
    dispatch(
      setDialogMessage(
        <AddModelForm
          onDone={() => {
            dispatch(setShowDialog(false));
          }}
        />,
      ),
    );
  }

  function onClickConfigureModels(e: React.MouseEvent) {
    e.stopPropagation();
    e.preventDefault();

    closeDropDown(buttonRef.current);

    navigate(CONFIG_ROUTES.MODELS);
  }

  const hasNoModels = allModels?.length === 0;

  return (
    <Listbox
      onChange={async (val: string) => {
        if (val === selectedModel?.title) return;
        void dispatch(
          updateSelectedModelByRole({
            selectedProfile,
            role: isInEdit ? "edit" : "chat",
            modelTitle: val,
          }),
        );
      }}
    >
      <div className="relative flex w-full min-w-0">
        <ListboxButton
          data-testid="model-select-button"
          ref={buttonRef}
          className="model-selector-trigger"
        >
          <span className="model-selector-label">
            {modelSelectTitle(selectedModel) || "Select model"}
          </span>
        </ListboxButton>
        <ListboxOptions className="chat-input-popup-menu kiro-model-selector-popup">
          <div className="kiro-model-panel-body">
            <div className="kiro-model-panel-header">
              <span className="kiro-model-panel-title">Model</span>
              <input
                className="kiro-model-selector-search"
                role="combobox"
                aria-label="Filter models"
                placeholder="Filter models"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
              />
              <Button
                onClick={(e) => {
                  e.stopPropagation();
                  onClickConfigureModels(e);
                }}
                variant="ghost"
                size="sm"
                className="my-0 h-5 w-5 p-0"
                title="Configure models"
              >
                <Cog6ToothIcon className="text-description h-3.5 w-3.5" />
              </Button>
            </div>

            <div className="kiro-model-selector-list">
              {isConfigLoading ? (
                <div className="text-description flex items-center gap-2 px-2 pb-2 pt-1 text-xs">
                  <ArrowPathIcon className="animate-spin-slow h-3 w-3" />
                  <span>Loading config</span>
                </div>
              ) : hasNoModels ? (
                <div className="text-description-muted px-2 py-4 text-center text-sm">
                  No models configured
                </div>
              ) : sortedOptions.filter((o) =>
                  o.title.toLowerCase().includes(filter.trim().toLowerCase()),
                ).length === 0 ? (
                <div className="context-picker-empty">No matching models</div>
              ) : (
                sortedOptions
                  .filter((o) =>
                    o.title.toLowerCase().includes(filter.trim().toLowerCase()),
                  )
                  .map((option, idx) => (
                    <ModelOption
                      option={option}
                      idx={idx}
                      key={idx}
                      showMissingApiKeyMsg={option.apiKey === ""}
                      isSelected={option.value === selectedModel?.title}
                    />
                  ))
              )}
            </div>

            {!isConfigLoading && (
              <div className="kiro-model-panel-settings">
                <ListboxOption
                  key={options.length}
                  onClick={onClickAddModel}
                  value={"addModel" as any}
                  fontSizeModifier={-2}
                  className="px-2 py-2"
                >
                  <span className="text-description text-2xs flex flex-row items-center">
                    <PlusIcon className="mr-1.5 h-3.5 w-3.5" />
                    Add Chat model
                  </span>
                </ListboxOption>
                <div className="kiro-model-panel-settings-note">
                  <code>{getMetaKeyLabel()}'</code> to toggle model
                </div>
              </div>
            )}
          </div>
        </ListboxOptions>
      </div>
    </Listbox>
  );
}

export default ModelSelect;
