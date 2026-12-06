/**
 * The 40 government departments this recruitment fills posts for (brief: "40 departments"), in the order they
 * choose from the merit list. Each has its own webhook (the simulator plays every department's server).
 * PWD stays second: the demo department login reads PWD's feed.
 */
const LIST = [
  ["REV", "Revenue", 120], ["PWD", "Public Works", 80], ["EDU", "School Education", 90], ["HLT", "Health and Family Welfare", 70],
  ["AGR", "Agriculture", 40], ["HOME", "Home (Police)", 110], ["FIN", "Finance", 30], ["RDPR", "Rural Development and Panchayat Raj", 60],
  ["UDD", "Urban Development", 35], ["WRD", "Water Resources", 30], ["ENE", "Energy", 25], ["TRN", "Transport", 30],
  ["FCS", "Food and Civil Supplies", 25], ["SWD", "Social Welfare", 30], ["WCD", "Women and Child Development", 35],
  ["LAB", "Labour", 15], ["IND", "Industries and Commerce", 20], ["FOR", "Forest, Ecology and Environment", 30],
  ["HED", "Higher Education", 25], ["MED", "Medical Education", 20], ["COOP", "Co-operation", 15], ["HORT", "Horticulture", 15],
  ["ANH", "Animal Husbandry and Fisheries", 20], ["TOUR", "Tourism", 10], ["IT", "Electronics and IT", 15],
  ["LAW", "Law and Parliamentary Affairs", 10], ["DPAR", "Personnel and Administrative Reforms", 15], ["EXC", "Excise", 20],
  ["CTD", "Commercial Taxes", 25], ["STAMP", "Registration and Stamps", 15], ["MINES", "Mines and Geology", 10],
  ["MINOR", "Minority Welfare", 10], ["BCW", "Backward Classes Welfare", 15], ["TWD", "Tribal Welfare", 15],
  ["YSD", "Youth Empowerment and Sports", 10], ["KAN", "Language and Culture", 10], ["INF", "Information and Public Relations", 10],
  ["PLAN", "Planning and Statistics", 10], ["HOUS", "Housing", 15], ["SKILL", "Skill Development", 10],
];
export const demoDepartments = (hook) => LIST.map(([code, name, posts]) => ({ code, name: `${name} Department`, posts, webhookUrl: hook(code) }));
