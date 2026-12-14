// OpenUI Lang 组件库定义：前后端共用同一套组件签名与响应式字段声明。
//
// - 前端通过 scripts/build-openui.mjs 打包到 web/vendor-built/openui.js；
// - 后端 src/core/openui.ts 用同一份 library 解析 ```openui 代码块并降级为飞书/微信 Markdown。
import { z } from "zod/v4";
import { action, createLibrary, defineComponent } from "@openuidev/lang-core";
import { reactive } from "@openuidev/lang-core/runtime";

const noop = () => null;
const anyChild = z.any();
const childrenProp = z.array(anyChild);
const optionSchema = z.union([
  z.string(),
  z.object({
    label: z.string(),
    value: z.string(),
  }),
]);
const galleryItemSchema = z.union([
  z.string(),
  z.object({
    src: z.string(),
    preview: z.string().optional(),
    title: z.string().optional(),
    name: z.string().optional(),
    date: z.string().optional(),
    caption: z.string().optional(),
  }),
]);

const Stack = defineComponent({
  name: "Stack",
  description: "纵向或横向排布子元素，常作为根容器",
  props: z.object({
    children: childrenProp,
    direction: z.enum(["column", "row"]).optional(),
    gap: z.enum(["sm", "md", "lg"]).optional(),
    align: z.enum(["stretch", "start", "center", "end"]).optional(),
  }),
  component: noop,
});

const Grid = defineComponent({
  name: "Grid",
  description: "响应式多列网格布局（窄屏自动折行），适合指标卡或双栏对比",
  props: z.object({
    children: childrenProp,
    columns: z.number().optional(),
    gap: z.enum(["sm", "md", "lg"]).optional(),
  }),
  component: noop,
});

const Card = defineComponent({
  name: "Card",
  description: "带边框与圆角的卡片容器，可带可选标题与副标题",
  props: z.object({
    children: childrenProp,
    title: z.string().optional(),
    subtitle: z.string().optional(),
  }),
  component: noop,
});

const Divider = defineComponent({
  name: "Divider",
  description: "分隔线",
  props: z.object({}),
  component: noop,
});

const Header = defineComponent({
  name: "Header",
  description: "区块标题与可选副标题",
  props: z.object({
    title: z.string(),
    subtitle: z.string().optional(),
  }),
  component: noop,
});

const Text = defineComponent({
  name: "Text",
  description: "正文或说明文字，支持基础行内 Markdown",
  props: z.object({
    content: z.string(),
    size: z.enum(["sm", "md", "lg"]).optional(),
    tone: z.enum(["default", "muted", "accent", "success", "warning", "danger"]).optional(),
  }),
  component: noop,
});

const Metric = defineComponent({
  name: "Metric",
  description: "KPI 指标卡：展示标签、主数值与可选涨跌变化",
  props: z.object({
    label: z.string(),
    value: z.union([z.string(), z.number()]),
    delta: z.string().optional(),
    tone: z.enum(["default", "success", "warning", "danger"]).optional(),
  }),
  component: noop,
});

const Badge = defineComponent({
  name: "Badge",
  description: "紧凑状态徽章",
  props: z.object({
    label: z.string(),
    tone: z.enum(["default", "info", "success", "warning", "danger"]).optional(),
  }),
  component: noop,
});

const Callout = defineComponent({
  name: "Callout",
  description: "高亮提示/告警/结论框",
  props: z.object({
    title: z.string(),
    body: z.string().optional(),
    tone: z.enum(["info", "success", "warning", "danger"]).optional(),
  }),
  component: noop,
});

const Progress = defineComponent({
  name: "Progress",
  description: "进度条（默认上限 100）",
  props: z.object({
    label: z.string(),
    value: z.number(),
    max: z.number().optional(),
    tone: z.enum(["default", "success", "warning", "danger"]).optional(),
  }),
  component: noop,
});

const KeyValue = defineComponent({
  name: "KeyValue",
  description: "键值对列表，适合配置摘要、参数清单或详情展示",
  props: z.object({
    items: z.array(
      z.object({
        label: z.string(),
        value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
      }),
    ),
  }),
  component: noop,
});

const Table = defineComponent({
  name: "Table",
  description: "数据表格：columns 为表头数组，rows 为二维数组（或对象数组）",
  props: z.object({
    columns: z.array(
      z.union([
        z.string(),
        z.object({
          key: z.string().optional(),
          label: z.string(),
          align: z.enum(["left", "center", "right"]).optional(),
        }),
      ]),
    ),
    rows: z.array(z.any()),
    caption: z.string().optional(),
  }),
  component: noop,
});

const Chart = defineComponent({
  name: "Chart",
  description: "数据图表（复用 ECharts）：支持 line / area / bar / pie / scatter",
  props: z.object({
    type: z.enum(["line", "area", "bar", "pie", "scatter"]),
    series: z.array(
      z.object({
        name: z.string().optional(),
        data: z.array(z.any()),
      }),
    ),
    title: z.string().optional(),
    x: z.array(z.union([z.string(), z.number()])).optional(),
    unit: z.string().optional(),
    xName: z.string().optional(),
    stack: z.boolean().optional(),
    horizontal: z.boolean().optional(),
    height: z.number().optional(),
  }),
  component: noop,
});

const Image = defineComponent({
  name: "Image",
  description: "展示单张本地图片（点击全屏预览），仅接受已下载的本地绝对路径",
  props: z.object({
    src: z.string(),
    caption: z.string().optional(),
    preview: z.string().optional(),
  }),
  component: noop,
});

const ImageGallery = defineComponent({
  name: "ImageGallery",
  description: "多列缩略图网格展示多张本地图片（点击全屏灯箱翻页/跳转/缩放），最多 200 张",
  props: z.object({
    items: z.array(galleryItemSchema),
    title: z.string().optional(),
    columns: z.number().optional(),
    total: z.number().optional(),
  }),
  component: noop,
});

const TabItem = defineComponent({
  name: "TabItem",
  description: "Tabs 的单个页签",
  props: z.object({
    id: z.string(),
    label: z.string(),
    children: childrenProp,
  }),
  component: noop,
});

const Tabs = defineComponent({
  name: "Tabs",
  description: "多页签切换容器，可双向绑定 $variable",
  props: z.object({
    items: z.array(TabItem.ref),
    active: reactive(z.string().optional()),
  }),
  component: noop,
});

const AccordionItem = defineComponent({
  name: "AccordionItem",
  description: "Accordion 的单个折叠项",
  props: z.object({
    title: z.string(),
    children: childrenProp,
    open: z.boolean().optional(),
  }),
  component: noop,
});

const Accordion = defineComponent({
  name: "Accordion",
  description: "手风琴折叠列表",
  props: z.object({
    items: z.array(AccordionItem.ref),
  }),
  component: noop,
});

const Form = defineComponent({
  name: "Form",
  description: "交互表单容器：支持字段校验、收集表单值并在提交时触发 action（默认回传给助手）",
  props: z.object({
    name: z.string(),
    children: childrenProp,
    submitLabel: z.string().optional(),
    action: action().optional(),
  }),
  component: noop,
});

const Input = defineComponent({
  name: "Input",
  description: "单行文本输入框，支持绑定 $variable 与必填校验",
  props: z.object({
    name: z.string(),
    label: z.string(),
    placeholder: z.string().optional(),
    value: reactive(z.string().optional()),
    required: z.boolean().optional(),
    type: z.enum(["text", "number", "email", "url", "date"]).optional(),
  }),
  component: noop,
});

const TextArea = defineComponent({
  name: "TextArea",
  description: "多行文本输入框，支持绑定 $variable 与必填校验",
  props: z.object({
    name: z.string(),
    label: z.string(),
    placeholder: z.string().optional(),
    value: reactive(z.string().optional()),
    required: z.boolean().optional(),
    rows: z.number().optional(),
  }),
  component: noop,
});

const Select = defineComponent({
  name: "Select",
  description: "下拉单选框，options 可传字符串数组或 {label, value} 数组",
  props: z.object({
    name: z.string(),
    label: z.string(),
    options: z.array(optionSchema),
    value: reactive(z.string().optional()),
    required: z.boolean().optional(),
  }),
  component: noop,
});

const Switch = defineComponent({
  name: "Switch",
  description: "开关控件，支持绑定布尔 $variable",
  props: z.object({
    name: z.string(),
    label: z.string(),
    checked: reactive(z.boolean().optional()),
    description: z.string().optional(),
  }),
  component: noop,
});

const Checkbox = defineComponent({
  name: "Checkbox",
  description: "复选框控件，支持绑定布尔 $variable",
  props: z.object({
    name: z.string(),
    label: z.string(),
    checked: reactive(z.boolean().optional()),
    description: z.string().optional(),
  }),
  component: noop,
});

const RadioGroup = defineComponent({
  name: "RadioGroup",
  description: "单选按钮组，options 可传字符串数组或 {label, value} 数组",
  props: z.object({
    name: z.string(),
    label: z.string(),
    options: z.array(optionSchema),
    value: reactive(z.string().optional()),
    required: z.boolean().optional(),
  }),
  component: noop,
});

const Slider = defineComponent({
  name: "Slider",
  description: "数值滑块控件，支持绑定数字 $variable",
  props: z.object({
    name: z.string(),
    label: z.string(),
    min: z.number().optional(),
    max: z.number().optional(),
    step: z.number().optional(),
    value: reactive(z.number().optional()),
  }),
  component: noop,
});

const Button = defineComponent({
  name: "Button",
  description: "可点击按钮：可触发 @ToAssistant / @Set / @Reset / @OpenUrl 或 Action([...])",
  props: z.object({
    label: z.string(),
    action: action().optional(),
    variant: z.enum(["primary", "secondary", "ghost", "danger"]).optional(),
    size: z.enum(["sm", "md"]).optional(),
    disabled: z.boolean().optional(),
  }),
  component: noop,
});

const ButtonRow = defineComponent({
  name: "ButtonRow",
  description: "水平排列的按钮组",
  props: z.object({
    buttons: childrenProp,
    align: z.enum(["start", "center", "end"]).optional(),
  }),
  component: noop,
});

export const openuiLibrary = createLibrary({
  root: "Stack",
  components: [
    Stack,
    Grid,
    Card,
    Divider,
    Header,
    Text,
    Metric,
    Badge,
    Callout,
    Progress,
    KeyValue,
    Table,
    Chart,
    Image,
    ImageGallery,
    Tabs,
    TabItem,
    Accordion,
    AccordionItem,
    Form,
    Input,
    TextArea,
    Select,
    Switch,
    Checkbox,
    RadioGroup,
    Slider,
    Button,
    ButtonRow,
  ],
});

export const OPENUI_COMPONENT_NAMES = Object.keys(openuiLibrary.components);
