import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import dayjs from "dayjs";
import relativeTime from "dayjs/plugin/relativeTime";
import {
  KanbanDB,
  ColumnWithTasks,
  createDBInstance,
  ColumnCapacityFullError,
} from "@kanban-mcp/db";

dayjs.extend(relativeTime);

/**
 * Creates an MCP server with all Kanban tools and prompts, using the given DB.
 * Used for both stdio (local) and SSE (remote) entry points.
 */
export function createMcpServer(kanbanDB: KanbanDB): McpServer {
  const mcpServer = new McpServer({
    name: "KanbanMCP",
    version: "1.2.0",
  });

  // SDK 1.25 tool/prompt have deep generics causing TS2589; use any at call sites
  const tool = mcpServer.tool.bind(mcpServer) as (...args: unknown[]) => void;
  const prompt = mcpServer.prompt.bind(mcpServer) as (...args: unknown[]) => void;

  tool(
    "create-kanban-board",
    "Create a new kanban board to plan and keep track of your tasks. Specify the goal of the project in 1-3 sentences.",
    { name: z.string(), projectGoal: z.string() },
    async ({ name, projectGoal }: { name: string; projectGoal: string }) => {
    const columns = [
      { name: "On Hold", position: 0, wipLimit: 0 }, // 0 means unlimited
      { name: "To Do", position: 1, wipLimit: 0 },
      { name: "In Progress", position: 2, wipLimit: 3 },
      { name: "Done", position: 3, wipLimit: 0, isDoneColumn: true },
    ];

    const landingColPos = 1; // The "To Do" column
    const { boardId } = kanbanDB.createBoard(
      name,
      projectGoal,
      columns,
      landingColPos
    );

    return {
      content: [
        {
          type: "text",
          text: `Created Kanban board "${name}" with ID: ${boardId}\n\nDefault columns created: ${columns
            .map((col: { name: string }) => col.name)
            .join(
              ", "
            )}\n\n"To Do" column set as landing column for new tasks.`,
        },
      ],
    };
  }
);

  tool(
    "update-kanban-board",
    "Update a kanban board's name, goal, or landing list.",
    {
      boardId: z.string(),
      name: z.string().optional(),
      goal: z.string().optional(),
      landingColumnId: z.string().nullable().optional(),
    },
    async ({
      boardId,
      name,
      goal,
      landingColumnId,
    }: {
      boardId: string;
      name?: string;
      goal?: string;
      landingColumnId?: string | null;
    }) => {
      try {
        const board = kanbanDB.updateBoard(boardId, {
          name,
          goal,
          landingColumnId,
        });

        if (!board) {
          return {
            content: [
              {
                type: "text",
                text: `Error: Could not find board with ID: ${boardId}`,
              },
            ],
            isError: true,
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `Updated board "${board.name}" (ID: ${board.id}).`,
            },
          ],
          boardInfo: board,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${err instanceof Error ? err.message : "Could not update board"}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  tool(
    "delete-kanban-board",
    "Delete a kanban board, including all lists and tasks on it.",
    { boardId: z.string() },
    async ({ boardId }: { boardId: string }) => {
      const changes = kanbanDB.deleteBoard(boardId);

      if (!changes) {
        return {
          content: [
            {
              type: "text",
              text: `Error: Could not delete board with ID: ${boardId}`,
            },
          ],
          isError: true,
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Deleted board with ID: ${boardId}`,
          },
        ],
      };
    }
  );

  tool(
    "create-board-list",
    "Create a list/column on a kanban board.",
    {
      boardId: z.string(),
      name: z.string(),
      position: z.number().int().min(0).optional(),
      wipLimit: z.number().int().min(0).optional(),
      isDoneColumn: z.boolean().optional(),
      isLanding: z.boolean().optional(),
    },
    async ({
      boardId,
      name,
      position,
      wipLimit,
      isDoneColumn,
      isLanding,
    }: {
      boardId: string;
      name: string;
      position?: number;
      wipLimit?: number;
      isDoneColumn?: boolean;
      isLanding?: boolean;
    }) => {
      try {
        const column = kanbanDB.createColumn(boardId, name, {
          position,
          wipLimit,
          isDoneColumn,
          isLanding,
        });

        return {
          content: [
            {
              type: "text",
              text: `Created list "${column.name}" with ID: ${column.id}`,
            },
          ],
          listInfo: column,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${err instanceof Error ? err.message : "Could not create list"}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  tool(
    "list-board-lists",
    "List all lists/columns for a kanban board.",
    { boardId: z.string() },
    async ({ boardId }: { boardId: string }) => {
      const board = kanbanDB.getBoardById(boardId);
      if (!board) {
        return {
          content: [
            {
              type: "text",
              text: `Error: Could not find board with ID: ${boardId}`,
            },
          ],
          isError: true,
        };
      }

      const columns = kanbanDB.getColumnsForBoard(boardId);
      const listString = columns
        .map(
          (column) =>
            `- ${column.name} (ID: ${column.id}, Position: ${column.position}, WIP: ${
              column.wip_limit > 0 ? column.wip_limit : "unlimited"
            }${column.id === board.landing_column_id ? ", landing" : ""}${
              column.is_done_column ? ", done" : ""
            })`
        )
        .join("\n");

      return {
        content: [
          {
            type: "text",
            text: columns.length
              ? `Retrieved ${columns.length} lists for board "${board.name}":\n\n${listString}`
              : `Board "${board.name}" has no lists.`,
          },
        ],
      };
    }
  );

  tool(
    "get-board-list-info",
    "Get details for a list/column, including task summaries.",
    { columnId: z.string() },
    async ({ columnId }: { columnId: string }) => {
      const column = kanbanDB.getColumnById(columnId);
      if (!column) {
        return {
          content: [
            {
              type: "text",
              text: `Error: Could not find list with ID: ${columnId}`,
            },
          ],
          isError: true,
        };
      }

      const board = kanbanDB.getBoardById(column.board_id);
      const tasks = kanbanDB.getTasksForColumn(columnId);
      const taskString = tasks
        .map((task) => `- ${task.title} (ID: ${task.id}, Position: ${task.position})`)
        .join("\n");

      return {
        content: [
          {
            type: "text",
            text: `List "${column.name}" (ID: ${column.id}) on board "${
              board?.name ?? column.board_id
            }": position ${column.position}, WIP ${
              column.wip_limit > 0 ? column.wip_limit : "unlimited"
            }${board?.landing_column_id === column.id ? ", landing list" : ""}${
              column.is_done_column ? ", done list" : ""
            }.\n\nTasks:\n\n${taskString || "No tasks."}`,
          },
        ],
        listInfo: {
          ...column,
          isLanding: board?.landing_column_id === column.id,
          tasks,
        },
      };
    }
  );

  tool(
    "update-board-list",
    "Update a list/column name, position, WIP limit, done-list flag, or landing-list flag.",
    {
      columnId: z.string(),
      name: z.string().optional(),
      position: z.number().int().min(0).optional(),
      wipLimit: z.number().int().min(0).optional(),
      isDoneColumn: z.boolean().optional(),
      isLanding: z.boolean().optional(),
    },
    async ({
      columnId,
      name,
      position,
      wipLimit,
      isDoneColumn,
      isLanding,
    }: {
      columnId: string;
      name?: string;
      position?: number;
      wipLimit?: number;
      isDoneColumn?: boolean;
      isLanding?: boolean;
    }) => {
      const column = kanbanDB.updateColumn(columnId, {
        name,
        position,
        wipLimit,
        isDoneColumn,
        isLanding,
      });

      if (!column) {
        return {
          content: [
            {
              type: "text",
              text: `Error: Could not find list with ID: ${columnId}`,
            },
          ],
          isError: true,
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Updated list "${column.name}" (ID: ${column.id}).`,
          },
        ],
        listInfo: column,
      };
    }
  );

  tool(
    "delete-board-list",
    "Delete a list/column and all tasks in it.",
    { columnId: z.string() },
    async ({ columnId }: { columnId: string }) => {
      const changes = kanbanDB.deleteColumn(columnId);

      if (!changes) {
        return {
          content: [
            {
              type: "text",
              text: `Error: Could not delete list with ID: ${columnId}`,
            },
          ],
          isError: true,
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Deleted list with ID: ${columnId}`,
          },
        ],
      };
    }
  );

  tool(
    "add-task-to-board",
  "Add a new task to the landing column (to-do) of a kanban board. Provide a title and content for the task. The content is a markdown string that should include a short description of what needs to be done, why it needs to be done, as well as acceptance criteria.",
  {
    boardId: z.string(),
    title: z.string(),
    content: z.string(),
  },
  async ({ boardId, title, content }: { boardId: string; title: string; content: string }) => {
    const board = kanbanDB.getBoardById(boardId);

    if (!board) {
      return {
        content: [
          {
            type: "text",
            text: `Error: Could not find board with ID: ${boardId}`,
          },
        ],
        isError: true,
      };
    }

    if (!board.landing_column_id) {
      return {
        content: [
          {
            type: "text",
            text: `Error: Board "${board.name}" does not have a landing column configured.`,
          },
        ],
        isError: true,
      };
    }

    // Find the landing column
    const column = kanbanDB.getColumnById(board.landing_column_id);

    if (!column) {
      return {
        content: [
          {
            type: "text",
            text: `Error: Could not find landing column with ID: ${board.landing_column_id}`,
          },
        ],
        isError: true,
      };
    }

    let task;

    try {
      task = kanbanDB.addTaskToColumn(board.landing_column_id, title, content);
    } catch (error) {
      if (error instanceof ColumnCapacityFullError) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error.message}. Complete some tasks in this column first.`,
            },
          ],
          isError: true,
        };
      } else {
        return {
          content: [
            {
              type: "text",
              text: `Error occurred while adding the task`,
            },
          ],
          isError: true,
        };
      }
    }

    return {
      content: [
        {
          type: "text",
          text: `Added task "${title}" to "${column.name}" column in board "${board.name}":\n\n${content}`,
        },
      ],
      taskInfo: {
        id: task.id,
        columnId: board.landing_column_id,
        title,
        content,
        position: task.position,
        createdAt: task.created_at,
        updatedAt: task.updated_at,
      },
    };
  }
);

  tool(
    "add-task-to-list",
    "Add a new task directly to a specific board list/column. Provide a title and markdown content for the task.",
    {
      columnId: z.string(),
      title: z.string(),
      content: z.string(),
    },
    async ({
      columnId,
      title,
      content,
    }: {
      columnId: string;
      title: string;
      content: string;
    }) => {
      const column = kanbanDB.getColumnById(columnId);

      if (!column) {
        return {
          content: [
            {
              type: "text",
              text: `Error: Could not find list with ID: ${columnId}`,
            },
          ],
          isError: true,
        };
      }

      try {
        const task = kanbanDB.addTaskToColumn(columnId, title, content);
        const board = kanbanDB.getBoardById(column.board_id);

        return {
          content: [
            {
              type: "text",
              text: `Added task "${title}" to list "${column.name}" on board "${
                board?.name ?? column.board_id
              }".`,
            },
          ],
          taskInfo: {
            id: task.id,
            columnId,
            title,
            content,
            position: task.position,
            createdAt: task.created_at,
            updatedAt: task.updated_at,
          },
        };
      } catch (error) {
        if (error instanceof ColumnCapacityFullError) {
          return {
            content: [
              {
                type: "text",
                text: `Error: ${error.message}. Complete or move tasks in this list first.`,
              },
            ],
            isError: true,
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `Error occurred while adding the task`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  tool(
    "move-task",
  "Move a task from one column to another, respecting WIP limits. Only move tasks into the Done column if the user approved that the task is done. When moving to Done, provide a short reason for completion.",
  {
    taskId: z.string(),
    targetColumnId: z.string(),
    reason: z.string().optional(),
  },
  async ({ taskId, targetColumnId, reason }: { taskId: string; targetColumnId: string; reason?: string }) => {
    const task = kanbanDB.getTaskById(taskId);

    if (!task) {
      return {
        content: [
          {
            type: "text",
            text: `Error: Could not find task with ID: ${taskId}`,
          },
        ],
        isError: true,
      };
    }

    // If the task is already in the target column, no need to move
    if (task.column_id === targetColumnId) {
      return {
        content: [
          {
            type: "text",
            text: `Task is already in the target column. To change its position within the column (e.g. put it first), use the tool **reorder-task-in-column** with arguments: taskId (string), position (number, 0-based; 0 = first in column).`,
          },
        ],
        isError: false,
      };
    }

    const targetColumn = kanbanDB.getColumnById(targetColumnId);

    if (!targetColumn) {
      return {
        content: [
          {
            type: "text",
            text: `Error: Could not find target column with ID: ${targetColumnId}`,
          },
        ],
        isError: true,
      };
    }

    const sourceColumn = kanbanDB.getColumnById(task.column_id);

    if (!sourceColumn) {
      return {
        content: [
          {
            type: "text",
            text: `Error: Could not find source column with ID: ${task.column_id}`,
          },
        ],
        isError: true,
      };
    }

    try {
      kanbanDB.moveTask(taskId, targetColumnId, reason);
    } catch (error) {
      if (error instanceof ColumnCapacityFullError) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error.message}. Work on tasks in the "${targetColumn.name}" column first.`,
            },
          ],
          isError: true,
        };
      } else {
        return {
          content: [
            {
              type: "text",
              text: `Error occurred while moving the task`,
            },
          ],
          isError: true,
        };
      }
    }

    const board = kanbanDB.getBoardById(targetColumn.board_id);
    const boardName = board ? board.name : "Unknown";

    return {
      content: [
        {
          type: "text",
          text: `Moved task "${task.title}" from "${sourceColumn.name}" to "${targetColumn.name}" column in board "${boardName}"`,
        },
      ],
    };
  }
);

  tool(
    "update-task",
    "Update an existing task's title and/or markdown content. Use get-task-info first to retrieve the current task.",
    {
      taskId: z.string(),
      title: z.string().optional(),
      content: z.string().optional(),
    },
    async ({
      taskId,
      title,
      content,
    }: {
      taskId: string;
      title?: string;
      content?: string;
    }) => {
      const task = kanbanDB.getTaskById(taskId);

      if (!task) {
        return {
          content: [
            {
              type: "text",
              text: `Error: Could not find task with ID: ${taskId}`,
            },
          ],
          isError: true,
        };
      }

      if (title === undefined && content === undefined) {
        return {
          content: [
            {
              type: "text",
              text: `Error: Provide title, content, or both to update task ${taskId}.`,
            },
          ],
          isError: true,
        };
      }

      const updatedTask = kanbanDB.updateTask(taskId, { title, content });

      if (!updatedTask) {
        return {
          content: [
            {
              type: "text",
              text: `Error: Could not update task with ID: ${taskId}`,
            },
          ],
          isError: true,
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Updated task "${updatedTask.title}" (ID: ${taskId}). Content has been saved.`,
          },
        ],
        taskInfo: {
          id: updatedTask.id,
          columnId: updatedTask.column_id,
          title: updatedTask.title,
          content: updatedTask.content,
          position: updatedTask.position,
          createdAt: updatedTask.created_at,
          updatedAt: updatedTask.updated_at,
        },
      };
    }
  );

  tool(
    "reorder-task-in-column",
    "Change the order of a task within its column. Position is 0-based (0 = first in column). Use get-board-info to see current task order and task IDs.",
    {
      taskId: z.string(),
      position: z.number().int().min(0),
    },
    async ({ taskId, position }: { taskId: string; position: number }) => {
      const task = kanbanDB.getTaskById(taskId);

      if (!task) {
        return {
          content: [
            {
              type: "text",
              text: `Error: Could not find task with ID: ${taskId}`,
            },
          ],
          isError: true,
        };
      }

      try {
        kanbanDB.reorderTaskInColumn(taskId, position);
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${err instanceof Error ? err.message : "Failed to reorder task"}`,
            },
          ],
          isError: true,
        };
      }

      const column = kanbanDB.getColumnById(task.column_id);
      const columnName = column ? column.name : "column";

      return {
        content: [
          {
            type: "text",
            text: `Moved task "${task.title}" to position ${position} (0-based) in "${columnName}".`,
          },
        ],
      };
    }
  );

  tool(
    "delete-task",
  "Delete a task from a kanban board.",
  {
    taskId: z.string(),
  },
  async ({ taskId }: { taskId: string }) => {
    const changes = kanbanDB.deleteTask(taskId);
    if (changes) {
      return {
        content: [
          {
            type: "text",
            text: `Deleted task with ID: ${taskId}`,
          },
        ],
      };
    }
    return {
      content: [
        {
          type: "text",
          text: `Error: Could not delete task with ID: ${taskId}`,
        },
      ],
      isError: true,
    };
  }
);

  tool(
    "get-board-info",
  "Get the full info of a kanban board, including columns and tasks (without task content).",
  {
    boardId: z.string(),
  },
  async ({ boardId }: { boardId: string }) => {
    const boardData = kanbanDB.getBoardWithColumnsAndTasks(boardId);

    if (!boardData) {
      return {
        content: [
          {
            type: "text",
            text: `Error: Could not find board with ID: ${boardId}`,
          },
        ],
        isError: true,
      };
    }

    const { board, columns } = boardData;

    const fullTaskListString = columns
      .map((col: ColumnWithTasks) => {
        return (
          `Column: ${col.name} (ID ${col.id}) (Capacity: ${
            col.wipLimit > 0 ? col.wipLimit : "unlimited"
          })\n` +
          col.tasks
            .map(
              (task: {
                title: string;
                id: string;
                position: number;
                createdAt: string;
                updatedAt: string;
                updateReason?: string;
              }) => {
                let taskInfo = `- ${task.title} (ID: ${task.id}, Position: ${
                  task.position
                }, Created At: ${dayjs(
                  task.createdAt
                ).fromNow()}, Updated At: ${dayjs(task.updatedAt).fromNow()}`;

                if (task.updateReason) {
                  taskInfo += `, Update reason: ${task.updateReason}`;
                }

                return taskInfo + ")";
              }
            )
            .join("\n")
        );
      })
      .join("\n\n");

    return {
      content: [
        {
          type: "text",
          text: `Retrieved board "${board.name}" with ${
            columns.length
          } columns and ${columns.reduce(
            (total: number, col: ColumnWithTasks) => total + col.tasks.length,
            0
          )} tasks.`,
        },
        {
          type: "text",
          text: `Board goal:\n\n${board.goal}`,
        },
        {
          type: "text",
          text: `Board tasks:\n\n${fullTaskListString}\n\nUse get-task-info to get the full content of a task.`,
        },
      ],
    };
  }
);

  tool(
    "get-task-info",
  "Get the full info of a task, including its content.",
  {
    taskId: z.string(),
  },
  async ({ taskId }: { taskId: string }) => {
    const task = kanbanDB.getTaskById(taskId);

    if (!task) {
      return {
        content: [
          {
            type: "text",
            text: `Error: Could not find task with ID: ${taskId}`,
          },
        ],
        isError: true,
      };
    }

    let responseText = `Retrieved task "${task.title}" with ID: ${task.id}.\n\nContent:\n\n${task.content}`;

    if (task.update_reason) {
      responseText += `\n\nUpdate reason: ${task.update_reason}`;
    }

    return {
      content: [
        {
          type: "text",
          text: responseText,
        },
      ],
    };
  }
);

  tool(
    "list-boards",
  "List all kanban boards in the database: Name, creation time, and goal.",
  {},
  async () => {
    const boards = kanbanDB.getAllBoards();

    if (boards.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: `No boards found.`,
          },
        ],
      };
    }

    const boardListString = boards
      .map(
        (board: {
          name: string;
          id: string;
          created_at: string;
          goal: string;
        }) =>
          `- ${board.name} (ID: ${board.id}, Created At: ${dayjs(
            board.created_at
          ).fromNow()}, Goal: ${board.goal})`
      )
      .join("\n");

    return {
      content: [
        {
          type: "text",
          text: `Retrieved ${boards.length} boards:\n\n${boardListString}`,
        },
      ],
    };
  }
);

  prompt(
    "create-kanban-based-project",
  { description: z.string() },
  ({ description }: { description: string }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `
        Help me with the following project:\n\n${description}\n\n
        First, create a kanban board for the project. Use this kanban board to keep track 
        of the project.
        Then ask me questions about the project, one question at a time, in order to divide 
        the project into tasks, which you can add to the kanban board.
        Only add tasks that you can complete yourself with the provided tools at your disposal.
        When you are done adding all the tasks, show me an overview of the board.
        `,
        },
      },
    ],
  })
);

  prompt(
    "make-progress-on-a-project",
    { project: z.string() },
    ({ project }: { project: string }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `
        Let's make progress on the following project:\n\n${project}\n\n
        Locate the kanban project in the list of boards. If it doesn't exist, tell me before creating one.
        After you located the correct board, get its info and pick the next task to work on.
        Move the task to the correct column before working on it, unless it's already in the correct column.
        Before moving a task to "done" make sure all the acceptance criteria are met, and if can't validate
        that by yourself, ask me if they are met.
        If you can't make progress, tell me why. 
        `,
          },
        },
      ],
    })
  );

  return mcpServer;
}

// Stdio entry point (local / Docker run). Skip when loaded by server-sse.
if (!process.env.MCP_SSE) {
  const folderPath = process.env.MCP_KANBAN_DB_FOLDER_PATH ?? "./db";
  const db = createDBInstance(folderPath);
  const kanbanDB = new KanbanDB(db);
  const mcpServer = createMcpServer(kanbanDB);

  const transport = new StdioServerTransport();
  mcpServer
    .connect(transport)
    .then(() => {
      console.error("MCP Server running on stdio");
    })
    .catch((err) => {
      console.error("MCP Server connection error", err);
      process.exit(1);
    });

  async function closeServer() {
    console.error("Closing MCP Server");
    await mcpServer.close();
    kanbanDB.close();
  }

  process.stdin.on("close", async () => {
    console.error("MCP Server closed");
    await closeServer();
    process.exit(0);
  });

  process.on("SIGINT", async () => {
    console.error("Shutting down servers...");
    await closeServer();
    process.exit(0);
  });

  process.on("SIGTERM", async () => {
    console.error("Shutting down servers...");
    await closeServer();
    process.exit(0);
  });
}
