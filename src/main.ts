import { Plugin, type Reference, getLinkpath } from 'obsidian';

import type { Task } from 'obsidian-tasks/src/Task/Task';
import { TaskGlobals } from 'obsidian-tasks/src/TaskGlobals';
import { i18n, initializeI18n } from 'obsidian-tasks/src/i18n/i18n';
import { Cache, State } from 'obsidian-tasks/src/Obsidian/Cache';
import { Commands } from 'obsidian-tasks/src/Commands';
import { GlobalQuery } from 'obsidian-tasks/src/Config/GlobalQuery';
import { TasksEvents } from 'obsidian-tasks/src/Obsidian/TasksEvents';
import { initializeFile } from 'obsidian-tasks/src/Obsidian/File';
import { InlineRenderer } from 'obsidian-tasks/src/Obsidian/InlineRenderer';
import { newLivePreviewExtension } from 'obsidian-tasks/src/Obsidian/LivePreviewExtension';
import { QueryRenderer } from './QueryRenderer';
// import { QueryRenderer } from 'obsidian-tasks/src/Renderer/QueryRenderer';
import { getSettings, updateSettings } from 'obsidian-tasks/src/Config/Settings';
// import { SettingsTab } from 'obsidian-tasks/src/Config/SettingsTab';
import { StatusRegistry } from 'obsidian-tasks/src/Statuses/StatusRegistry';
import { log, logging } from 'obsidian-tasks/src/lib/logging';
import { EditorSuggestor } from 'obsidian-tasks/src/Suggestor/EditorSuggestorPopup';
import { StatusSettings } from 'obsidian-tasks/src/Config/StatusSettings';
import { GlobalFilter } from 'obsidian-tasks/src/Config/GlobalFilter';
import { QueryFileDefaults } from 'obsidian-tasks/src/Query/QueryFileDefaults';
import { LinkResolver } from 'obsidian-tasks/src/Task/LinkResolver';



/* This is an example of a plugin that uses the Obsidian Tasks codebase as a library. */
export default class ExampleTaskExtension extends Plugin {
    private cache: Cache | undefined;
    public taskGlobals: TaskGlobals | undefined;
    public inlineRenderer: InlineRenderer | undefined;
    public queryRenderer: QueryRenderer | undefined;

    async onload() {
        this.taskGlobals = new TaskGlobals();

        await initializeI18n();

        logging.registerConsoleLogger();
        log('info', i18n.t('main.loadingPlugin', { name: this.manifest.name, version: this.manifest.version }));

        await this.loadSettings();

        // Configure logging.
        const { loggingOptions } = getSettings();
        logging.configure(loggingOptions);

        // Configure LinkResolver.getInstance().resolve(), to ensure that links know where Obsidian will resolve them to:
        LinkResolver.getInstance().setGetFirstLinkpathDestFn((link: Reference, sourcePath: string) => {
            const linkpath = getLinkpath(link.link);
            const tFile = this.app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath);
            return tFile ? tFile.path : null;
        });

        const events = new TasksEvents({ obsidianEvents: this.app.workspace });

        // TODO: Implement settings tab for example plugin
        // this.addSettingTab(new SettingsTab({ plugin: this, events }));

        initializeFile({
            metadataCache: this.app.metadataCache,
            vault: this.app.vault,
            workspace: this.app.workspace,
        });

        // Load configured status types.
        await this.loadTaskStatuses();

        this.cache = new Cache({
            metadataCache: this.app.metadataCache,
            vault: this.app.vault,
            workspace: this.app.workspace,
            events,
        });

        this.inlineRenderer = new InlineRenderer({ plugin: this, app: this.app });
        this.queryRenderer = new QueryRenderer({ taskGlobals: this.taskGlobals, plugin: this, events });

        // Update types.json.
        this.setObsidianPropertiesTypes();

        this.registerEditorExtension(newLivePreviewExtension());
        this.registerEditorSuggest(new EditorSuggestor(this.app, getSettings(), this.taskGlobals));
        new Commands({ taskGlobals: this.taskGlobals, plugin: this });
    }

    async loadTaskStatuses() {
        const { statusSettings } = getSettings();
        StatusSettings.applyToStatusRegistry(statusSettings, StatusRegistry.getInstance());
    }

    onunload() {
        log('info', i18n.t('main.unloadingPlugin', { name: this.manifest.name, version: this.manifest.version }));
        this.cache?.unload();
    }

    async loadSettings() {
        let newSettings = await this.loadData();
        updateSettings(newSettings);

        // Fetch the updated settings, in case the user has not yet edited the settings,
        // in which case newSettings is currently empty.
        newSettings = getSettings();
        GlobalFilter.getInstance().set(newSettings.globalFilter);
        GlobalFilter.getInstance().setRemoveGlobalFilter(newSettings.removeGlobalFilter);
        GlobalQuery.getInstance().set(newSettings.globalQuery);

        await this.loadTaskStatuses();
    }

    async saveSettings() {
        await this.saveData(getSettings());
    }

    public getTasks(): Task[] {
        if (this.cache === undefined) {
            return [] as Task[];
        } else {
            return this.cache.getTasks();
        }
    }

    public getState(): State {
        if (this.cache === undefined) {
            return State.Cold;
        }
        return this.cache.getState();
    }

    /**
     * Add {@link QueryFileDefaults} properties to the Obsidian vault's types.json file,
     * so that they are available via auto-complete in the File Properties panel.
     */
    private setObsidianPropertiesTypes() {
        // Credit: this code based on ideas...
        // by:
        //      @SkepticMystic
        // in:
        //      https://github.com/SkepticMystic/breadcrumbs/blob/d380407678ce64f5668550d270b1035bc1a767f8/src/main.ts#L47-L64
        try {
            // @ts-expect-error TS2339: Property metadataTypeManager does not exist on type App
            const metadataTypeManager = this.app.metadataTypeManager;
            const all_properties = metadataTypeManager.getAllProperties();

            const defaults = new QueryFileDefaults();
            for (const field of defaults.allPropertyNamesSorted()) {
                const property_type = defaults.propertyType(field);
                if (all_properties[field]?.type === property_type) {
                    continue;
                }
                metadataTypeManager.setType(field, property_type);
            }
        } catch (error) {
            console.error('setObsidianPropertiesTypes error', error);
        }
    }
}
