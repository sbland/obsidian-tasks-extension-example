import {
    type CachedMetadata,
    type Debouncer,
    type EventRef,
    type MarkdownPostProcessorContext,
    MarkdownRenderChild,
    MarkdownRenderer,
    Plugin,
    type TAbstractFile,
    TFile,
    debounce,
} from 'obsidian';
import type { App } from 'obsidian';
import type { TaskGlobals } from 'obsidian-tasks/src/TaskGlobals';
import { GlobalQuery } from 'obsidian-tasks/src/Config/GlobalQuery';
import { getQueryForQueryRenderer } from 'obsidian-tasks/src/Query/QueryRendererHelper';
import type { State } from 'obsidian-tasks/src/Obsidian/Cache';
import type { TasksEvents } from 'obsidian-tasks/src/Obsidian/TasksEvents';
import { TasksFile } from 'obsidian-tasks/src/Scripting/TasksFile';
import type { Task } from 'obsidian-tasks/src/Task/Task';
import { QueryResultsRenderer } from 'obsidian-tasks/src/Renderer/QueryResultsRenderer';
import { TaskLineRenderer, createAndAppendElement } from 'obsidian-tasks/src/Renderer/TaskLineRenderer';
import {
    createBacklinksClickHandler,
    createBacklinksMousedownHandler,
    createEditTaskPencilClickHandler,
} from 'obsidian-tasks/src/Renderer/QueryRendererClickHandlers';

type RenderParams = { tasks: Task[]; state: State };

/**
 * `QueryRenderer` is responsible for rendering queries in Markdown code blocks
 * annotated with the 'tasks' processor.
 *
 * It manages the initialization of query rendering related tasks, processing metadata,
 * and adding rendered content to the DOM.
 */
export class QueryRenderer {
    private readonly app: App;
    private readonly taskGlobals: TaskGlobals;
    private readonly events: TasksEvents;

    constructor({ taskGlobals, plugin, events }: { taskGlobals: TaskGlobals; plugin: Plugin; events: TasksEvents }) {
        this.app = plugin.app;
        this.taskGlobals = taskGlobals;
        this.events = events;

        plugin.registerMarkdownCodeBlockProcessor('tasksb', (source, el, ctx) => {
            plugin.app.workspace.onLayoutReady(() => {
                this.addQueryRenderChild(source, el, ctx);
            });
        });
    }

    public addQueryRenderChild = this._addQueryRenderChild.bind(this);

    private async _addQueryRenderChild(source: string, element: HTMLElement, context: MarkdownPostProcessorContext) {
        // Issues with this first implementation of accessing properties in query files:
        //  - If the file was created in the last second or two, any CachedMetadata is probably
        //    not yet available, so empty.
        //  - Multi-line properties are supported, but they cannot contain
        //    continuation lines.
        const app = this.app;
        const filePath = context.sourcePath;
        const tFile = app.vault.getAbstractFileByPath(filePath);
        let fileCache: CachedMetadata | null = null;
        if (tFile && tFile instanceof TFile) {
            fileCache = app.metadataCache.getFileCache(tFile);
        }
        const tasksFile = new TasksFile(filePath, fileCache ?? {});

        const queryRenderChild = new QueryRenderChild({
            app: app,
            taskGlobals: this.taskGlobals,
            events: this.events,
            container: element,
            source,
            tasksFile,
        });
        context.addChild(queryRenderChild);
        queryRenderChild.load();
    }
}

/**
 * A class that extends {@link MarkdownRenderChild} to render query results dynamically in Obsidian.
 *
 * This class listens to various Obsidian events such as metadata updates, cache changes, and
 * file renames, and re-renders query results when relevant data changes. It supports dynamic
 * updates, including reloading query results at midnight to ensure accurate relative date queries.
 *
 * The generation of HTML to render task lines is done by {@link QueryResultsRenderer}.
 */
class QueryRenderChild extends MarkdownRenderChild {
    private readonly app: App;
    private readonly taskGlobals: TaskGlobals;
    private readonly events: TasksEvents;

    private renderEventRef: EventRef | undefined;
    private reloadSearchResultsEventRef: EventRef | undefined;
    private queryReloadTimeout: NodeJS.Timeout | undefined;

    private isCacheChangedSinceLastRedraw = false;
    private observer: IntersectionObserver | null = null;

    private readonly queryResultsRenderer: QueryResultsRenderer;
    private readonly debouncedRenderFn: Debouncer<[RenderParams], void>;

    constructor({
        app,
        taskGlobals,
        events,
        container,
        source,
        tasksFile,
    }: {
        app: App;
        taskGlobals: TaskGlobals;
        events: TasksEvents;
        container: HTMLElement;
        source: string;
        tasksFile: TasksFile;
    }) {
        super(container);

        this.app = app;

        this.queryResultsRenderer = new QueryResultsRenderer(
            this.containerEl.className,
            source,
            tasksFile,
            MarkdownRenderer.render,
            this,
            this.app,
            TaskLineRenderer.obsidianMarkdownRenderer,
            {
                allTasks: () => this.taskGlobals.getTasks(),
                allMarkdownFiles: () => this.app.vault.getMarkdownFiles(),
                backlinksClickHandler: createBacklinksClickHandler(this.app),
                backlinksMousedownHandler: createBacklinksMousedownHandler(this.app),
                editTaskPencilClickHandler: createEditTaskPencilClickHandler(this.app),
            },
        );

        this.queryResultsRenderer.query.debug('[render] QueryRenderChild.constructor() entered');

        this.taskGlobals = taskGlobals;
        this.events = events;

        this.debouncedRenderFn = debounce((params: RenderParams) => this.render(params), 300, true);
    }

    onload() {
        this.queryResultsRenderer.query.debug('[render] QueryRenderChild.onload() entered');

        // Process the current cache state:
        this.events.triggerRequestCacheUpdate(this.render.bind(this));

        // Listen to future changes:
        this.renderEventRef = this.events.onCacheUpdate(this.render.bind(this));
        this.reloadSearchResultsEventRef = this.events.onReloadOpenSearchResults(this.rereadQueryFromFile.bind(this));

        this.reloadQueryAtMidnight();

        this.registerEvent(
            this.app.metadataCache.on('changed', (sourceFile, _data, fileCache) => {
                const filePath = sourceFile.path;
                if (filePath !== this.queryResultsRenderer.filePath) {
                    // We get notified of edits to all files, and are only interested in the
                    // file where our query is.
                    return;
                }

                this.handleMetadataOrFilePathChange(filePath, fileCache);
            }),
        );

        this.registerEvent(
            this.app.vault.on('rename', (tFile: TAbstractFile, oldPath: string) => {
                if (oldPath !== this.queryResultsRenderer.filePath) {
                    return;
                }

                let fileCache: CachedMetadata | null = null;
                if (tFile && tFile instanceof TFile) {
                    fileCache = this.app.metadataCache.getFileCache(tFile);
                }
                this.handleMetadataOrFilePathChange(tFile.path, fileCache);
            }),
        );

        this.setupVisibilityObserver();
    }

    private setupVisibilityObserver() {
        if (this.observer) {
            return;
        }

        this.observer = new IntersectionObserver(([entry]) => {
            if (!this.containerEl.isShown()) {
                return;
            }

            // entry describes a single visibility change for the specific element we are observing.
            // It is safe to assume `entry.target === this.containerEl` here.
            if (!entry.isIntersecting) {
                return;
            }

            this.queryResultsRenderer.query.debug(
                `[render][observer] Became visible, isCacheChangedSinceLastRedraw:${this.isCacheChangedSinceLastRedraw}`,
            );
            if (this.isCacheChangedSinceLastRedraw) {
                this.queryResultsRenderer.query.debug('[render][observer] ... updating search results');
                this.render({ tasks: this.taskGlobals.getTasks(), state: this.taskGlobals.getState() })
                    .then()
                    .catch((e) => console.error(e));
            }
        });

        this.observer.observe(this.containerEl);
    }

    private handleMetadataOrFilePathChange(filePath: string, fileCache: CachedMetadata | null) {
        const oldTasksFile = this.queryResultsRenderer.tasksFile;
        const newTasksFile = new TasksFile(filePath, fileCache ?? {});

        // Has anything changed which might change the query results?
        const differentPath = oldTasksFile.path !== newTasksFile.path;
        const differentFrontmatter = !oldTasksFile.rawFrontmatterIdenticalTo(newTasksFile);
        const queryNeedsReloading = differentPath || differentFrontmatter;

        if (queryNeedsReloading) {
            this.queryResultsRenderer.setTasksFile(newTasksFile);
            this.events.triggerRequestCacheUpdate(this.render.bind(this));
        }
    }

    onunload() {
        this.queryResultsRenderer.query.debug('[render] QueryRenderChild.onunload() entered');

        if (this.renderEventRef !== undefined) {
            this.events.off(this.renderEventRef);
        }

        if (this.reloadSearchResultsEventRef !== undefined) {
            this.events.off(this.reloadSearchResultsEventRef);
        }

        if (this.queryReloadTimeout !== undefined) {
            clearTimeout(this.queryReloadTimeout);
        }

        // Cancel any pending debounced renders
        this.debouncedRenderFn.cancel();

        this.observer?.disconnect();
        this.observer = null;
    }

    /**
     * Reloads the query after midnight to update results from relative date queries.
     *
     * For example, the query `due today` changes every day. This makes sure that all query results
     * are re-rendered after midnight every day to ensure up-to-date results without having to
     * reload obsidian. Creating a new query object from the source re-applies the relative dates
     * to "now".
     */
    private reloadQueryAtMidnight(): void {
        const midnight = new Date();
        midnight.setHours(24, 0, 0, 0);
        const now = new Date();

        const millisecondsToMidnight = midnight.getTime() - now.getTime();

        this.queryReloadTimeout = setTimeout(() => {
            this.queryResultsRenderer.query = getQueryForQueryRenderer(
                this.queryResultsRenderer.source,
                GlobalQuery.getInstance(),
                this.queryResultsRenderer.tasksFile,
            );
            // Process the current cache state:
            this.events.triggerRequestCacheUpdate(this.render.bind(this));
            this.reloadQueryAtMidnight();
        }, millisecondsToMidnight + 1000); // Add buffer to be sure to run after midnight.
    }

    private debouncedRender(params: RenderParams): void {
        this.debouncedRenderFn(params);
    }

    private async render({ tasks, state }: RenderParams) {
        // We got here because the Cache reported a change in at least one task in the vault.
        // So note that any results we have already drawn are now out-of-date:
        this.isCacheChangedSinceLastRedraw = true;

        requestAnimationFrame(async () => {
            // We have to wrap the rendering inside requestAnimationFrame() to ensure
            // that we get correct values for isConnected and isShown().
            if (!this.containerEl.isConnected) {
                // Example reasons why we might not be "connected":
                // - This Tasks query block is contained within another plugin's code block,
                //   such as a Tabs plugin. The file is closed and that plugin has not correctly
                //   tidied up, so we have not been deleted.
                this.queryResultsRenderer.query.debug(
                    '[render] Ignoring redraw request, as code block is not connected.',
                );
                return;
            }

            if (!this.containerEl.isShown()) {
                // Example reasons why we might not be "shown":
                // - We are in a collapsed callout.
                // - We are in a note which is obscured by another note.
                // - We are in a Tabs plugin, in a tab which is not at the front.
                // - The user has not yet scrolled to this code block's position in the file.
                this.queryResultsRenderer.query.debug('[render] Ignoring redraw request, as code block is not shown.');
                return;
            }

            await this.renderResults(state, tasks);

            // Our results are now up-to-date:
            this.isCacheChangedSinceLastRedraw = false;
        });
    }

    private async renderResults(state: State, tasks: Task[]) {
        const content = createAndAppendElement('div', this.containerEl);
        const titleEl = createAndAppendElement('div', content);
        titleEl.innerText = "Hello example plugin! Here's the task query results:";

        await this.queryResultsRenderer.render(state, tasks, content);

        this.containerEl.firstChild?.replaceWith(content);
    }

    private rereadQueryFromFile() {
        this.queryResultsRenderer.rereadQueryFromFile();
        this.isCacheChangedSinceLastRedraw = true;
        this.debouncedRender({ tasks: this.taskGlobals.getTasks(), state: this.taskGlobals.getState() });
    }
}
